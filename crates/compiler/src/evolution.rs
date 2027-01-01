//! 比较已校验的两版计划，只说明可见差异和需要复核的操作。
//! 上版缺失不能证明首次创建，本版缺失不能证明可以删除物理数据。
mod assembly;
mod evidence;
mod extension;
mod field_usage;
mod index_extension;
mod migration;
mod projection;

pub use assembly::check_migration_assembly;
pub use evidence::{DataState, Evidence, Ledger};
pub use extension::{TextExtension, check_text_extension, check_text_switch};
pub use field_usage::{FieldUsage, field_usage};
pub use index_extension::{IndexExtension, check_index_extension};
pub use migration::{Location, Migration, Proposal};
pub use projection::{Delivery, compare_candidates};

use crate::constraint;
use nowui_ir::{
    Action, AggregateOrderKind, ApiPlan, Condition, FieldKind, FieldRef, KeyGroup, KeyPredicate,
    MAX_SAFE_INTEGER, Model, OrderBy, Projection, ReadBound, SourceSpan, UniqueMatch,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Evolution<'a> {
    pub previous_build_id: String,
    pub build_id: String,
    pub changes: Vec<Change>,
    pub migration: Migration<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub entity: &'static str,
    pub id: String,
    pub aspect: &'static str,
    pub before: Value,
    pub after: Value,
    pub before_span: Option<SourceSpan>,
    pub after_span: Option<SourceSpan>,
    pub operation_ids: Vec<String>,
}

#[derive(Default)]
struct Item {
    span: Option<SourceSpan>,
    properties: BTreeMap<&'static str, Value>,
    operations: BTreeSet<String>,
    default_users: BTreeSet<String>,
}

type Index = BTreeMap<(&'static str, String), Item>;

fn item<'a>(
    index: &'a mut Index,
    entity: &'static str,
    id: &str,
    span: &SourceSpan,
) -> &'a mut Item {
    let entry = index.entry((entity, id.to_owned())).or_default();
    entry.span = Some(span.clone());
    entry.properties.insert("file", json!(span.file));
    entry
}

fn protected_inputs(inputs: &[nowui_ir::ProtectedInput]) -> Value {
    Value::Array(
        inputs
            .iter()
            .map(|input| json!({"fieldId":input.field_id, "input":input.input}))
            .collect(),
    )
}

struct Usage<'a> {
    models: BTreeMap<&'a str, &'a Model>,
    affected: BTreeMap<&'a str, BTreeSet<String>>,
    default_users: BTreeMap<&'a str, BTreeSet<String>>,
}

impl<'a> Usage<'a> {
    /// 系统维护的列会影响迁移核对，不属于用户输入或 set 赋值。
    fn system_writes(&mut self, op: &str, model: &str, creating: bool) {
        for field in &self.models[model].fields {
            if field.kind == FieldKind::UpdatedAt || creating && field.kind.is_system() {
                self.affected
                    .entry(&field.id)
                    .or_default()
                    .insert(op.to_owned());
            }
        }
    }

    fn column(&self, model: &str, name: &str) -> &'a nowui_ir::Field {
        self.models[model]
            .fields
            .iter()
            .find(|f| f.name == name)
            .expect("已校验字段")
    }

    fn field(&mut self, op: &str, model: &str, name: &str) -> &'a str {
        let field = self.column(model, name);
        for id in [&self.models[model].id, &field.id] {
            self.affected.entry(id).or_default().insert(op.to_owned());
        }
        &field.id
    }

    /// 按公开输入路径比较实际生效的限制。省略一侧边界时仍须继承原字段。
    fn input_constraints(&self, parameters: Vec<constraint::Input<'_>>) -> BTreeMap<String, Value> {
        let mut inputs = BTreeMap::new();
        for input in parameters {
            let field = self.column(input.model, input.field);
            let rule = input.rule;
            let nullable = rule.and_then(|r| r.nullable).unwrap_or(field.nullable);
            let mut value = json!({
                "fieldId": field.id, "kind": field.kind, "optional": input.optional, "nullable": nullable,
            });
            match field.kind {
                FieldKind::Text => {
                    value["maxLength"] =
                        json!(rule.and_then(|r| r.max_length).or(field.max_length));
                }
                FieldKind::Integer => {
                    value["min"] = json!(
                        rule.and_then(|r| r.min)
                            .or(field.min)
                            .unwrap_or(-MAX_SAFE_INTEGER)
                    );
                    value["max"] = json!(
                        rule.and_then(|r| r.max)
                            .or(field.max)
                            .unwrap_or(MAX_SAFE_INTEGER)
                    );
                }
                FieldKind::Boolean => {}
                _ => continue,
            }
            inputs.insert(input.path, value);
        }
        inputs
    }

    fn primary(&mut self, op: &str, model: &str) -> &'a str {
        let key = self.models[model]
            .fields
            .iter()
            .find(|f| f.kind == FieldKind::PrimaryKey)
            .expect("已校验主键");
        self.field(op, model, &key.name)
    }

    /// 只改金额时要核对其原币种。若允许改币种，还要核对共用它的每个金额。
    /// 这些是可能的核对依赖，绝不向实际赋值列补项。
    fn currency_checks(
        &mut self,
        op: &str,
        model: &str,
        targets: &BTreeSet<&str>,
    ) -> BTreeMap<&'a str, &'a str> {
        let mut checks = BTreeMap::new();
        for amount in &self.models[model].fields {
            let Some(currency) = amount.decimal.as_ref().and_then(|s| s.currency.as_ref()) else {
                continue;
            };
            let amount_id = amount.id.as_str();
            let currency_id = currency.field_id.as_str();
            if targets.contains(amount_id) || targets.contains(currency_id) {
                checks.insert(amount_id, currency_id);
                for id in [amount_id, currency_id] {
                    self.affected.entry(id).or_default().insert(op.to_owned());
                }
            }
        }
        checks
    }

    fn reference(&mut self, op: &str, base: &str, source: &FieldRef) -> Value {
        let key = source.via.as_ref().map(|via| {
            let foreign = self.field(op, base, via);
            let target = self.primary(op, &source.model);
            json!([foreign, target])
        });
        json!({
            "modelId": self.models[source.model.as_str()].id,
            "fieldId": self.field(op, &source.model, &source.field),
            "join": key
        })
    }

    fn condition(&mut self, op: &str, model: &str, term: &Condition) -> Value {
        json!({
            "source": self.reference(op, model, &term.field),
            "comparison": term.comparison,
            "value": term.value,
        })
    }

    fn conditions(&mut self, op: &str, model: &str, terms: &[Condition]) -> Value {
        Value::Array(
            terms
                .iter()
                .map(|term| self.condition(op, model, term))
                .collect(),
        )
    }

    fn command_result(&mut self, op: &str, model: &str, result: &nowui_ir::CommandResult) -> Value {
        let order = match &result.order_by {
            Some(order) => self.order(op, model, std::slice::from_ref(order)),
            None => json!("input"),
        };
        json!({
            "name": result.name, "maxItems": result.max_items,
            "projection": self.projection(op, model, &result.projection),
            "order": order
        })
    }

    fn update(
        &mut self,
        op: &str,
        command: &nowui_ir::Command,
        source: Option<&str>,
    ) -> BTreeMap<&'static str, Value> {
        let model = &command.model;
        self.system_writes(op, model, false);
        let guard = [&command.key, &command.version]
            .map(|a| json!({"input": a.input, "fieldId": self.field(op, model, &a.field)}));
        let mut required = vec![&command.key.input, &command.version.input];
        let mut optional = Vec::new();
        let mut targets = BTreeSet::new();
        let mut write = Vec::new();
        for assignment in &command.set {
            let id = self.field(op, model, &assignment.field);
            targets.insert(id);
            write.push(json!({"input": assignment.input, "fieldId": id}));
            if source.is_some() {
                required.push(&assignment.input);
            } else {
                optional.push(&assignment.input);
            }
        }
        let mut properties = BTreeMap::from([
            ("kind", json!("command")),
            ("model", json!(self.models[model.as_str()].id)),
            (
                "modelProvider",
                json!(self.models[model.as_str()].module_id),
            ),
            (
                "input",
                json!({"items":command.items,"required":required,"optional":optional}),
            ),
            ("limits", json!([command.min_items, command.max_items])),
            ("guard", json!(guard)),
            ("write", json!(write)),
            ("recovery", json!(command.recovery)),
        ]);
        if !command.protected_inputs.is_empty() {
            properties.insert(
                "protectedInputs",
                protected_inputs(&command.protected_inputs),
            );
        }
        if let Some(state) = &command.precondition {
            properties.insert("precondition", self.condition(op, model, state));
        }
        let checks = self.currency_checks(op, model, &targets);
        if let Some(result) = &command.result {
            let mut output = self.command_result(op, model, result);
            // 读回只按原批次的完整主键集合。位置由计划核对，不作为合同差异。
            output["readBack"] = json!({
                "input": format!("{}.{}", command.items, command.key.input),
                "fieldId": self.field(op, model, &command.key.field),
            });
            properties.insert("output", output);
        }
        if !checks.is_empty() {
            properties.insert("currencyChecks", json!(checks));
        }
        let limits = self.input_constraints(constraint::update_inputs(command, source));
        if !limits.is_empty() {
            properties.insert("inputConstraints", json!(limits));
        }
        properties
    }

    fn insert(&mut self, op: &str, insert: &nowui_ir::Insert) -> Value {
        let model = &insert.model;
        self.system_writes(op, model, true);
        // 只有可省略的输入和未列入 values 的创建列才会使用模型默认值。
        let required: BTreeSet<_> = insert
            .values
            .iter()
            .filter(|v| !v.optional)
            .map(|v| v.field.as_str())
            .collect();
        for field in &self.models[model.as_str()].fields {
            if field.default.is_some() && !required.contains(field.name.as_str()) {
                self.default_users
                    .entry(&field.id)
                    .or_default()
                    .insert(op.to_owned());
            }
        }
        let values: Vec<_> = insert
            .values
            .iter()
            .map(|source| {
                json!({
                    "fieldId": self.field(op, model, &source.field),
                    "input": source.input, "optional": source.optional
                })
            })
            .collect();
        let key = self.field(op, model, &insert.key);
        json!({
            "model": self.models[model.as_str()].id,
            "items": insert.items,
            "limits": [insert.min_items, insert.max_items],
            "key": key,
            "values": values
        })
    }

    fn reference_target(&mut self, op: &str, target: &str) -> Value {
        json!({"modelId": self.models[target].id, "fieldId": self.primary(op, target)})
    }

    fn unique_keys(&mut self, op: &str, model: &str, keys: &[UniqueMatch]) -> Vec<Value> {
        keys.iter()
            .map(|key| {
                let target = self
                    .column(model, &key.input)
                    .references
                    .as_deref()
                    .expect("已核对外键");
                json!({
                    "input": key.input, "fieldId": self.field(op, model, &key.input),
                    "reference": self.reference_target(op, target),
                })
            })
            .collect()
    }

    fn unique_bound(
        &mut self,
        op: &str,
        model: &str,
        keys: &[UniqueMatch],
        predicate: Option<&KeyPredicate>,
    ) -> Value {
        let keys = self.unique_keys(op, model, keys);
        let predicate = predicate.map(|KeyPredicate::IsNull { field_id, .. }| {
            let column = self.models[model]
                .fields
                .iter()
                .find(|f| f.id == *field_id)
                .expect("已核对条件字段");
            Predicate::IsNull {
                field_id: self.field(op, model, &column.name).to_owned(),
            }
        });
        json!({"kind": "uniqueOne", "keys": keys, "predicate": predicate})
    }

    fn projected_source(&mut self, op: &str, model: &str, field: &FieldRef) -> Value {
        let mut source = self.reference(op, model, field);
        // 返回本行的外键也依赖其目标身份，但没有读取目标行。
        let column = self.column(&field.model, &field.field);
        if let Some(target) = column.references.as_deref() {
            source["reference"] = self.reference_target(op, target);
        }
        if let Some(currency) = column.decimal.as_ref().and_then(|s| s.currency.as_ref()) {
            source["currencyFieldId"] = json!(currency.field_id);
        }
        source
    }

    fn projection(&mut self, op: &str, model: &str, fields: &[Projection]) -> Value {
        Value::Array(
            fields
                .iter()
                .map(|item| {
                    let mut source = self.projected_source(op, model, &item.field);
                    if let Some(rule) = &item.masked {
                        source["mask"] = json!(rule.mask);
                        source["nullable"] = json!(self.column(model, &item.field.field).nullable);
                    }
                    if let Some(via) = &item.field.via {
                        let key = self.column(model, via);
                        let target = self.column(&item.field.model, &item.field.field);
                        source["nullable"] = json!(key.nullable || target.nullable);
                        // 即使目标列本就可空，展示可空路径也需额外核对源外键的读取权限。
                        if key.nullable {
                            source["requiredReadKeyId"] = json!(key.id);
                        }
                    }
                    json!({ "name": item.name, "source": source })
                })
                .collect(),
        )
    }

    fn order(&mut self, op: &str, model: &str, order: &[OrderBy]) -> Value {
        Value::Array(
            order
                .iter()
                .map(|term| {
                    json!({
                        "direction": term.direction, "source": self.reference(op, model, &term.field)
                    })
                })
                .collect(),
        )
    }
}

/// 组与组之间无先后关系，组内的字段必须保持实际列序。
fn key_groups(groups: &[KeyGroup]) -> Vec<Vec<&str>> {
    let mut keys: Vec<_> = groups
        .iter()
        .filter(|group| group.predicate.is_none())
        .map(|group| {
            group
                .fields
                .iter()
                .map(|member| member.field_id.as_str())
                .collect::<Vec<_>>()
        })
        .collect();
    keys.sort_unstable();
    keys
}

// 结构摘要与核验报告共用同一种条件描述，不比较文件位置。
#[derive(Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
struct PartialUnique {
    fields: Vec<String>,
    predicate: Predicate,
}

#[derive(Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Predicate {
    IsNull { field_id: String },
}

fn partial_unique(model: &Model) -> Vec<PartialUnique> {
    let mut conditions = Vec::new();
    for group in &model.unique {
        let Some(KeyPredicate::IsNull { field_id, .. }) = &group.predicate else {
            continue;
        };
        conditions.push(PartialUnique {
            fields: group.fields.iter().map(|f| f.field_id.clone()).collect(),
            predicate: Predicate::IsNull {
                field_id: field_id.clone(),
            },
        });
    }
    conditions.sort_unstable();
    conditions
}

fn index(plan: &ApiPlan) -> Index {
    let mut index = Index::new();
    let assembly = &plan.assembly;
    let application = item(
        &mut index,
        "application",
        &assembly.application.id,
        &assembly.application.span,
    );
    application
        .operations
        .extend(plan.operations.iter().map(|op| op.id.clone()));
    application.properties.extend([
        (
            "project",
            json!([
                assembly.project.id,
                assembly.project.name,
                assembly.project.version
            ]),
        ),
        ("sdkAbi", json!([assembly.sdk_version, assembly.sdk_abi])),
        ("maxRequestBytes", json!(plan.max_request_bytes)),
    ]);
    for package in &assembly.modules {
        let module = index.entry(("module", package.id.clone())).or_default();
        module.properties.extend([
            ("name", json!(package.name)),
            ("version", json!(package.version)),
            ("manifest", json!(package.manifest)),
        ]);
        module.operations.extend(
            plan.operations
                .iter()
                .filter(|op| {
                    op.module_id == package.id
                        || op
                            .service_calls
                            .iter()
                            .any(|call| call.module_id == package.id)
                })
                .map(|op| op.id.clone()),
        );
    }
    for group in &assembly.groups {
        for member in &group.members {
            let op = item(&mut index, "operation", &member.id, &member.declaration);
            op.operations.insert(member.id.clone());
            op.properties.extend([
                ("name", json!(member.name)),
                ("provider", json!(group.module_id)),
                ("group", json!(group.name)),
                ("selected", json!(group.selected_at.is_some())),
            ]);
        }
    }

    let mut usage = Usage {
        models: plan.models.iter().map(|m| (m.name.as_str(), m)).collect(),
        affected: BTreeMap::new(),
        default_users: BTreeMap::new(),
    };
    for operation in &plan.operations {
        let op = &operation.id;
        // 私有函数内联或改名不改变公开能力。实际读取仍按下面的字段和条件核对。
        let mut services = Vec::new();
        for call in &operation.service_calls {
            if let Some(id) = &call.service_id {
                let service = item(&mut index, "service", id, &call.declaration);
                service.operations.insert(op.clone());
                service.properties.extend([
                    ("name", json!(call.name)),
                    ("provider", json!(call.module_id)),
                ]);
                services.push(id);
            }
        }
        let entry = item(&mut index, "operation", op, &operation.span);
        if let Some(access) = &operation.access {
            entry.properties.insert("access", json!(access.mode));
        }
        if !services.is_empty() {
            entry.properties.insert("serviceCalls", json!(services));
        }
        let limits =
            usage.input_constraints(constraint::filter_and_create_inputs(&operation.action));
        if !limits.is_empty() {
            entry.properties.insert("inputConstraints", json!(limits));
        }
        match &operation.action {
            Action::Authentication(auth) => {
                entry.properties.extend([
                    ("kind", json!("authentication")),
                    ("access", json!(auth.access)),
                    ("intent", json!(auth.intent.method())),
                ]);
                if let Some(input) = auth.intent.source() {
                    let source = usage.reference(op, &input.field.model, &input.field);
                    entry.properties.insert("source", source);
                }
            }
            Action::Query(query) => {
                let base = &query.model;
                if !query.protected_inputs.is_empty() {
                    entry
                        .properties
                        .insert("protectedInputs", protected_inputs(&query.protected_inputs));
                }
                let filters: Vec<_> = query
                    .filters
                    .iter()
                    .map(|f| {
                        json!({
                            "input": f.input, "operator": f.operator, "required": f.required,
                            "source": usage.projected_source(op, base, &f.field)
                        })
                    })
                    .collect();
                entry.properties.extend([
                    ("kind", json!("query")),
                    ("model", json!(usage.models[base.as_str()].id)),
                    (
                        "input",
                        json!(query.filters.iter().map(|f| &f.input).collect::<Vec<_>>()),
                    ),
                    ("output", usage.projection(op, base, &query.projection)),
                    ("filter", json!(filters)),
                    ("order", usage.order(op, base, &query.order_by)),
                    ("defaultPageSize", json!(query.page.default_page_size)),
                    ("maxPageSize", json!(query.page.max_page_size)),
                ]);
                if !query.exists.is_empty() {
                    let parent = &usage.models[base.as_str()].id;
                    let parent_key = usage.primary(op, base);
                    let groups = query
                        .exists
                        .iter()
                        .map(|group| {
                            let child = &group.foreign_key.model;
                            json!({
                                "parentModelId": parent,
                                "parentKey": parent_key,
                                "foreignKey": usage.reference(op, child, &group.foreign_key),
                                "conditions": usage.conditions(op, child, &group.conditions),
                            })
                        })
                        .collect();
                    entry.properties.insert("exists", Value::Array(groups));
                }
            }
            Action::BoundedQuery(query) => {
                let base = query.model.as_str();
                let bound = match &query.bound {
                    ReadBound::One { key } => json!({
                        "kind": "one", "input": key.input,
                        "fieldId": usage.field(op, base, &key.field)
                    }),
                    ReadBound::UniqueOne {
                        keys, predicate, ..
                    } => usage.unique_bound(op, base, keys, predicate.as_ref()),
                    ReadBound::UniqueSet {
                        items,
                        min_items,
                        max_items,
                        keys,
                        ..
                    } => json!({
                        "kind": "uniqueSet", "items": items,
                        "minItems": min_items, "maxItems": max_items,
                        "keys": usage.unique_keys(op, base, keys)
                    }),
                    ReadBound::KeySet {
                        key,
                        min_items,
                        max_items,
                    } => json!({
                        "kind": "keySet", "input": key.input,
                        "fieldId": usage.field(op, base, &key.field),
                        "minItems": min_items, "maxItems": max_items
                    }),
                    ReadBound::Limit { limit, .. } => json!({"kind": "limit", "limit": limit}),
                };
                entry.properties.extend([
                    ("kind", json!("boundedQuery")),
                    ("model", json!(usage.models[base].id)),
                    ("bound", bound),
                    ("output", usage.projection(op, base, &query.projection)),
                    ("order", usage.order(op, base, &query.order_by)),
                    ("result", json!(query.result)),
                    ("resultMaxItems", json!(query.result_max_items)),
                ]);
                if matches!(
                    query.bound,
                    ReadBound::One { .. } | ReadBound::UniqueOne { .. }
                ) {
                    entry
                        .properties
                        .insert("resultNullable", json!(query.on_missing.is_none()));
                    if let Some(missing) = &query.on_missing {
                        entry.properties.insert("error", json!(missing.code));
                    }
                }
            }
            Action::AggregateQuery(query) => {
                let base = query.model.as_str();
                let aggregate = &query.aggregate;
                let key = usage.projected_source(op, base, &aggregate.key);
                // 输出与排序共用这一项合计。原列改为可空后，空合计排在最后。
                let mut sum = usage.reference(op, base, &aggregate.sum);
                sum["nullable"] = json!(usage.column(base, &aggregate.sum.field).nullable);
                let mut output = json!({
                    "keyName": query.key_name,
                    "key": key,
                    "countName": aggregate.count_name,
                    "sumName": aggregate.sum_name,
                    "sum": sum,
                });
                if !query.extrema.is_empty() {
                    let extrema = query.extrema.iter().map(|item| {
                        // 每个极值都来自某一行，继承原列值域。多行合计仍按 Int64 核对。
                        let field = usage.column(base, &item.field.field);
                        let (min, max) = crate::model::integer_bounds(field)
                            .expect("已校验分组极值原列的整数范围");
                        let mut source = usage.reference(op, base, &item.field);
                        source["nullable"] = json!(field.nullable);
                        source["min"] = json!(min);
                        source["max"] = json!(max);
                        json!({
                            "kind": item.kind,
                            "name": item.name,
                            "source": source,
                        })
                    });
                    output["extrema"] = Value::Array(extrema.collect());
                }
                let order = query.order_by.each_ref().map(|term| {
                    let source = match term.kind {
                        AggregateOrderKind::Sum => &sum,
                        AggregateOrderKind::Key => &key,
                    };
                    json!({"kind": term.kind, "direction": term.direction, "source": source})
                });
                entry.properties.extend([
                    ("kind", json!("aggregateQuery")),
                    ("model", json!(usage.models[base].id)),
                    ("filter", usage.conditions(op, base, &query.conditions)),
                    ("aggregate", output),
                    ("order", json!(order)),
                    ("limit", json!(query.limit)),
                    ("result", json!(query.result)),
                    ("resultMaxItems", json!(query.result_max_items)),
                ]);
            }
            Action::CollectionSave(s) => {
                let child = &s.version.field.model;
                // 差集可能新增子行，系统列由创建路径维护。父行只用于锁定和核对范围。
                usage.system_writes(op, child, true);
                let lock = &s.lock;
                let input = json!({
                    "key": s.parent.input, "version": s.version_input.name,
                    "items": s.items.name, "target": s.target.name, "clear": s.clear.name,
                });
                let collection = json!({
                    "moduleId": operation.module_id,
                    "parentKey": usage.reference(op, &s.key.field.model, &s.key.field),
                    "foreignKey": usage.reference(op, child, &s.version.field),
                    "member": usage.reference(op, child, &s.member.field),
                });
                let protection = json!({
                    "id": lock.id, "mode": lock.mode, "slot": lock.slot, "keyName": lock.key_name,
                });
                let guard = [&s.current_key, &s.current_version]
                    .map(|p| usage.reference(op, child, &p.field));
                let errors = [&s.invalid, &s.stale, &s.unchanged].map(|e| &e.code);
                entry.properties.extend([
                    ("kind", json!("collectionSave")),
                    ("input", input),
                    ("limits", json!([0, s.max_items])),
                    ("collection", collection),
                    ("lock", protection),
                    ("guard", json!(guard)),
                    (
                        "order",
                        usage.order(op, child, std::slice::from_ref(&s.order_by)),
                    ),
                    ("error", json!(errors)),
                ]);
            }
            Action::CollectionQuery(query) => {
                let parent = &query.key.field.model;
                let child = &query.version.field.model;
                let scope = usage.reference(op, parent, &query.key.field);
                let foreign = usage.reference(op, child, &query.version.field);
                let member = usage.reference(op, child, &query.member.field);
                entry.properties.extend([
                    ("kind", json!("collectionQuery")),
                    ("input", json!(query.parent.input)),
                    ("collection", json!({
                        "moduleId": operation.module_id, "parentKey": scope,
                        "foreignKey": foreign, "member": member,
                    })),
                    ("output", json!({
                        "scope": query.scope, "key": query.key.name, "version": query.version.name,
                        "items": query.items, "member": query.member.name,
                    })),
                    ("order", usage.order(op, child, std::slice::from_ref(&query.order_by))),
                    ("resultMaxItems", json!(query.max_items)),
                    ("error", json!(query.on_missing.code)),
                ]);
            }
            Action::TotalQuery(query) => {
                let base = query.model.as_str();
                // 空输入仍有一行。计数没有来源列，合计结果始终允许 null。
                let mut sum = usage.reference(op, base, &query.sum);
                sum["nullable"] = json!(true);
                entry.properties.extend([
                    ("kind", json!("totalQuery")),
                    ("model", json!(usage.models[base].id)),
                    ("filter", usage.conditions(op, base, &query.conditions)),
                    (
                        "aggregate",
                        json!({
                            "countName": query.count_name,
                            "sumName": query.sum_name,
                            "sum": sum,
                        }),
                    ),
                    ("result", json!(query.result)),
                    ("resultMinItems", json!(query.result_min_items)),
                    ("resultMaxItems", json!(query.result_max_items)),
                ]);
            }
            Action::GroupedQuery(query) => {
                let base = &query.model;
                let child = &query.child_model;

                let filter = usage.conditions(op, child, &query.conditions);
                let join = json!({
                    "key": usage.reference(op, base, &query.key),
                    "foreignKey": usage.reference(op, child, &query.foreign_key),
                });
                let aggregate = json!({
                    "key": usage.reference(op, child, &query.aggregate.key),
                    "countName": query.aggregate.count_name,
                    "sumName": query.aggregate.sum_name,
                    "sum": usage.reference(op, child, &query.aggregate.sum),
                });
                entry.properties.extend([
                    ("kind", json!("groupedQuery")),
                    ("model", json!(usage.models[base.as_str()].id)),
                    ("childModel", json!(usage.models[child.as_str()].id)),
                    ("join", join),
                    ("filter", filter),
                    ("aggregate", aggregate),
                    ("output", usage.projection(op, base, &query.projection)),
                    ("order", usage.order(op, base, &query.order_by)),
                    ("previewKey", usage.reference(op, child, &query.preview.key)),
                    (
                        "previewOutput",
                        usage.projection(op, child, &query.preview.projection),
                    ),
                    (
                        "previewOrder",
                        usage.order(op, child, &query.preview.order_by),
                    ),
                    ("previewLimit", json!(query.preview.limit)),
                    ("itemsName", json!(query.preview.items_name)),
                    ("hasMoreName", json!(query.preview.has_more_name)),
                    ("defaultPageSize", json!(query.page.default_page_size)),
                    ("maxPageSize", json!(query.page.max_page_size)),
                    ("error", json!(query.missing_error)),
                ]);
            }
            Action::Create(create) => {
                let path = json!({
                    "fieldId": usage.field(op, &create.parent.model, &create.path.field),
                    "prefix": create.path.prefix,
                });
                let link = usage.reference(op, &create.child.model, &create.foreign_key);
                entry.properties.extend([
                    ("kind", json!("create")),
                    ("parent", usage.insert(op, &create.parent)),
                    ("child", usage.insert(op, &create.child)),
                    ("maxTotalItems", json!(create.max_total_items)),
                    ("path", path),
                    ("foreignKey", link),
                    (
                        "output",
                        usage.command_result(op, &create.parent.model, &create.result),
                    ),
                    ("recovery", json!(create.recovery)),
                ]);
            }
            Action::Delete(delete) => {
                let mut required = vec![&delete.key.input, &delete.version.input];
                if let Some(lock) = delete.lock.as_deref() {
                    required.push(&lock.input);
                    entry.properties.insert(
                        "lock",
                        json!({
                            "moduleId": operation.provider_id(),
                            "id": lock.id,
                            "mode": lock.mode,
                            "slot": lock.slot,
                            "keyName": lock.key_name,
                            "key": usage.reference(op, &lock.key.model, &lock.key),
                            "input": lock.input,
                            "foreignKey": usage.reference(op, &delete.model, &lock.foreign_key),
                        }),
                    );
                }
                let guard = [&delete.key, &delete.version].map(|item| {
                    json!({
                        "input": item.input,
                        "fieldId": usage.field(op, &delete.model, &item.field),
                    })
                });
                entry.properties.extend([
                    ("kind", json!("delete")),
                    ("model", json!(usage.models[delete.model.as_str()].id)),
                    ("input", json!({"items":delete.items,"required":required})),
                    ("limits", json!([delete.min_items, delete.max_items])),
                    ("guard", json!(guard)),
                ]);
            }
            Action::Command(command) => {
                entry.properties.extend(usage.update(op, command, None));
            }
            Action::VariantCommand(variant) => {
                // 分支名决定输入和用途。调换声明顺序或对调等价的 if 与 else 不改变合同。
                let branches: BTreeMap<_, _> = variant
                    .branches
                    .iter()
                    .map(|branch| {
                        (
                            &branch.name,
                            usage.update(op, &branch.command, Some(&variant.source)),
                        )
                    })
                    .collect();
                entry.properties.extend([
                    ("kind", json!("variantCommand")),
                    ("source", json!(variant.source)),
                    ("tag", json!(variant.tag)),
                    ("branches", json!(branches)),
                ]);
            }
        }
    }

    for model in &plan.models {
        let entry = item(&mut index, "model", &model.id, &model.span);
        entry.operations = usage.affected.remove(model.id.as_str()).unwrap_or_default();
        entry.properties.extend([
            ("name", json!(model.name)),
            ("table", json!(model.table)),
            ("provider", json!(model.module_id)),
        ]);
        for (kind, groups) in [("unique", &model.unique), ("indexes", &model.indexes)] {
            let keys = key_groups(groups);
            if !keys.is_empty() {
                entry.properties.insert(kind, json!(keys));
            }
        }
        let partial = partial_unique(model);
        if !partial.is_empty() {
            entry.properties.insert("partialUnique", json!(partial));
        }
        for field in &model.fields {
            let entry = item(&mut index, "field", &field.id, &field.span);
            entry.operations = usage.affected.remove(field.id.as_str()).unwrap_or_default();
            entry.default_users = usage
                .default_users
                .remove(field.id.as_str())
                .unwrap_or_default();
            entry.operations.extend(entry.default_users.iter().cloned());
            // 显式安全边界与缺省值等效。未收紧上限时保持原结构摘要。
            if let Some(max) = field.max.filter(|&n| n < MAX_SAFE_INTEGER) {
                entry.properties.insert("max", json!(max));
            }
            if field.kind == FieldKind::Enum {
                entry
                    .properties
                    .insert("enumValues", json!(crate::model::enum_keys(field)));
            }
            if let Some(spec) = &field.decimal {
                entry.properties.insert(
                    "decimal",
                    json!({
                        "precision": spec.precision, "scale": spec.scale
                    }),
                );
                if let Some(currency) = &spec.currency {
                    entry
                        .properties
                        .insert("currencyFieldId", json!(currency.field_id));
                }
            }
            if field.sensitive.is_some() {
                entry.properties.insert("sensitive", json!(true));
            }
            entry.properties.extend([
                ("name", json!(field.name)),
                ("column", json!(field.column)),
                ("model", json!(model.id)),
                ("kind", json!(field.kind)),
                ("nullable", json!(field.nullable)),
                ("default", json!(field.default)),
                ("min", json!(field.min.filter(|&n| n > -MAX_SAFE_INTEGER))),
                ("maxLength", json!(field.max_length)),
                (
                    "references",
                    json!(
                        field
                            .references
                            .as_ref()
                            .map(|name| &usage.models[name.as_str()].id)
                    ),
                ),
            ]);
        }
    }
    index
}

pub fn compare<'a>(
    previous: &ApiPlan,
    next: &ApiPlan,
    evidence: &'a Evidence,
) -> Result<Evolution<'a>, String> {
    let before = index(previous);
    let after = index(next);
    let changes = changes(&before, &after);
    let migration = migration::plan(previous, next, &before, &after, &changes, evidence)?;
    Ok(Evolution {
        previous_build_id: previous.build_id.clone(),
        build_id: next.build_id.clone(),
        changes,
        migration,
    })
}

/// 两版均须先经 `read_plan` 核验，包含父子绑定、输入约束和按原父项返回的主键。
/// 只比较跨构建的创建合同。目标库、历史连续性、规范化版本与核对权限仍由宿主另证。
pub fn check_create_receipt_contract(
    previous: &ApiPlan,
    next: &ApiPlan,
    provider_application_id: &str,
    operation_id: &str,
) -> Result<(), String> {
    if previous.build_id == next.build_id {
        return Err("跨版创建合同核对需要两个不同的构建".into());
    }
    check_migration_assembly(previous, next)?;
    for plan in [previous, next] {
        if plan.assembly.application.id != provider_application_id || plan.has_access_exceptions() {
            return Err("创建回执须属于指定提供方应用，且不能有访问例外".into());
        }
        let op = plan
            .operations
            .iter()
            .find(|op| op.id == operation_id)
            .ok_or("未选用指定的创建根操作")?;
        if !matches!(op.action, Action::Create(_)) || !op.service_calls.is_empty() {
            return Err("创建回执只支持根操作直接执行的父子创建".into());
        }
        if !plan
            .models
            .iter()
            .all(crate::model::has_current_system_fields)
        {
            return Err("创建回执须具备完整的系统字段及原声明位置".into());
        }
    }

    // 只取结构摘要与实际变化归属，不把迁移提议当成回执历史证明。
    let evidence = Evidence::default();
    let report = compare(previous, next, &evidence)?;
    if report.migration.previous_structure_digest() != report.migration.target_structure_digest() {
        return Err("创建回执跨版核对要求已选模型结构一致".into());
    }
    if report.changes.iter().any(|change| {
        (change.entity == "operation" && change.id == operation_id)
            || change.operation_ids.iter().any(|id| id == operation_id)
    }) {
        return Err("创建根操作或其依赖的合同已改变".into());
    }
    Ok(())
}

fn changes(before: &Index, after: &Index) -> Vec<Change> {
    let mut changes = Vec::new();
    for key in before.keys().chain(after.keys()).collect::<BTreeSet<_>>() {
        let old = before.get(key);
        let new = after.get(key);
        let mut record = |aspect, before, after| {
            let affected: BTreeSet<_> = old
                .into_iter()
                .chain(new)
                .flat_map(|item| {
                    if aspect == "default" {
                        &item.default_users
                    } else {
                        &item.operations
                    }
                })
                .cloned()
                .collect();
            changes.push(Change {
                entity: key.0,
                id: key.1.clone(),
                aspect,
                before,
                after,
                before_span: old.and_then(|i| i.span.clone()),
                after_span: new.and_then(|i| i.span.clone()),
                operation_ids: affected.into_iter().collect(),
            })
        };
        let (Some(old), Some(new)) = (old, new) else {
            record(
                "presence",
                json!(old.map(|i| &i.properties)),
                json!(new.map(|i| &i.properties)),
            );
            continue;
        };
        let aspects: BTreeSet<_> = old
            .properties
            .keys()
            .chain(new.properties.keys())
            .copied()
            .collect();
        for aspect in aspects {
            let previous = old.properties.get(aspect);
            let current = new.properties.get(aspect);
            if previous != current {
                record(aspect, json!(previous), json!(current));
            }
        }
    }
    changes
}

#[test]
fn system_columns_follow_the_written_model_and_write_kind() {
    let span = json!({"file":"schema.ts","start":0,"end":1});
    let model = |id: &str| {
        let fields = ["primaryKey", "version", "createdAt", "updatedAt"].map(|kind| {
            json!({
                "id": format!("{id}/{kind}"), "name": kind, "column": kind,
                "kind": kind, "nullable": false, "span": span,
            })
        });
        serde_json::from_value::<Model>(json!({
            "moduleId":"m", "id":id, "name":id, "table":id, "fields":fields, "span":span,
        }))
        .unwrap()
    };
    let parent = model("p");
    let child = model("c");
    let mut usage = Usage {
        models: BTreeMap::from([("p", &parent), ("c", &child)]),
        affected: BTreeMap::new(),
        default_users: BTreeMap::new(),
    };
    usage.system_writes("insert", "c", true);
    usage.system_writes("update", "c", false);
    assert_eq!(usage.affected.len(), 3);
    for id in ["c/version", "c/createdAt"] {
        assert_eq!(usage.affected[id], BTreeSet::from(["insert".to_owned()]));
    }
    assert_eq!(
        usage.affected["c/updatedAt"],
        BTreeSet::from(["insert".to_owned(), "update".to_owned()])
    );
}
