//! 只序列化客户端核对请求和结果所需的公开事实。源码和存储映射留在原计划。
use super::Selection;
use nowui_ir::{
    ApiPlan, Assignment, BoundedQuery, Direction, FieldKind, FieldRef, MAX_SAFE_INTEGER, Model,
    Operation, Projection, ReadBound,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

mod create;
mod cursor;
mod page;
mod totals;
mod update;
pub(super) use create::create;
pub(super) use cursor::cursor;
pub(super) use page::page;
pub(super) use totals::totals;
pub(super) use update::{delete, update, variant};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Contract<'a> {
    pub(crate) operation_id: &'a str,
    name: &'a str,
    #[serde(flatten)]
    kind: Kind,
    input: Input<'a>,
    output: Output<'a>,
    errors: Vec<&'a str>,
}

/// 只在本次已核准的展示接线中传递。不会写入候选或端计划。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListColumns<'a> {
    pub key: &'a str,
    pub text: &'a str,
    pub default_page_size: u32,
    pub max_items: u32,
    pub max_length: u32,
}

impl<'a> Contract<'a> {
    pub(crate) fn list_columns(&self) -> Option<&ListColumns<'a>> {
        let Input::Page(input) = &self.input else {
            return None;
        };
        input.ordered_list.as_ref()
    }
}

impl<'a> super::Candidate<'a> {
    // 只把指定查询交给本次受信前端。主键依据不能从公开的 UUID 声明推断。
    pub(crate) fn frontend_query(&self, id: &str) -> Result<Vec<u8>, crate::Failure> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Query<'a> {
            provider_application_id: &'a str,
            target: super::Target,
            build_id: &'a str,
            candidate_id: &'a str,
            operation: &'a Contract<'a>,
            #[serde(skip_serializing_if = "Option::is_none")]
            ordered_key: Option<&'a str>,
        }

        let unsupported = || crate::Failure::configuration("当前投影没有对应的首显查询");
        let operation = self
            .operations
            .iter()
            .find(|op| op.operation_id == id && matches!(op.kind, Kind::Query))
            .ok_or_else(unsupported)?;
        let ordered_key = match (&operation.input, &operation.output) {
            (Input::Uuid { .. }, Output::NullableObject { .. }) => None,
            (Input::Page(_), Output::Page { .. }) if *self.target == super::Target::Web => {
                Some(operation.list_columns().ok_or_else(unsupported)?.key)
            }
            _ => return Err(unsupported()),
        };
        serde_json::to_vec(&Query {
            provider_application_id: self.provider_application_id,
            target: *self.target,
            build_id: self.build_id,
            candidate_id: &self.candidate_id,
            operation,
            ordered_key,
        })
        .map_err(|_| crate::Failure::tool("无法编码首显查询"))
    }

    fn show_operation<I>(&self, q: &nowui_ir::client::ShowQuery<I>) -> Option<&Contract<'a>> {
        self.operations.iter().find(|op| {
            self.provider_application_id == q.provider_application_id
                && self.build_id == q.build_id
                && self.candidate_id == q.candidate_id
                && op.operation_id == q.operation_id
                && op.name == q.name
                && matches!(op.kind, Kind::Query)
        })
    }

    pub(crate) fn show_list_columns(
        &self,
        show: &nowui_ir::client::ShowList,
    ) -> Option<&ListColumns<'a>> {
        self.show_operation(&show.query)?
            .list_columns()
            .filter(|columns| {
                columns.key == show.list.row_key && columns.text == show.list.text_field
            })
    }

    pub(crate) fn allows_show(&self, show: &nowui_ir::client::Show) -> bool {
        use nowui_ir::client::ShowField;
        let q = &show.query;
        let u = &show.update;
        let Some(op) = self.show_operation(q) else {
            return false;
        };
        let Output::NullableObject { name, fields } = &op.output else {
            return false;
        };
        matches!(op.input, Input::Uuid { name } if name == q.input.name)
            && *name == u.object
            && fields.iter().any(|field| {
                field.name == u.field
                    && matches!(
                        (&u.kind, &field.value),
                        (ShowField::Uuid, Value::Uuid { nullable: false })
                            | (
                                ShowField::Text,
                                Value::Text {
                                    nullable: false,
                                    ..
                                }
                            )
                    )
            })
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Kind {
    Query,
    Command {
        recovery: Option<nowui_ir::Recovery>,
    },
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Input<'a> {
    None,
    Uuid {
        name: &'a str,
    },
    UuidArray {
        name: &'a str,
        min_items: u32,
        max_items: u32,
    },
    Page(page::PageInput<'a>),
    CursorPage {
        min_page_size: u32,
        default_page_size: u32,
        max_page_size: u32,
    },
    BatchCreate {
        #[serde(flatten)]
        parent: CreateRows<'a>,
        max_total_items: u32,
        child: CreateRows<'a>,
    },
    BatchUpdate {
        name: &'a str,
        min_items: u32,
        max_items: u32,
        fields: Vec<InputField<'a>>,
    },
    BatchDelete {
        name: &'a str,
        min_items: u32,
        max_items: u32,
        fields: Vec<InputField<'a>>,
    },
    VariantUpdate {
        name: &'a str,
        tag: &'a str,
        branches: Vec<Branch<'a>>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateRows<'a> {
    name: &'a str,
    min_items: u32,
    max_items: u32,
    fields: Vec<InputField<'a>>,
}

#[derive(Serialize)]
struct Branch<'a> {
    name: &'a str,
    input: Input<'a>,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Output<'a> {
    Void,
    Object {
        name: &'a str,
        fields: Vec<Field<'a>>,
    },
    NullableObject {
        name: &'a str,
        fields: Vec<Field<'a>>,
    },
    List {
        name: &'a str,
        max_items: u32,
        fields: Vec<Field<'a>>,
    },
    Page {
        name: &'a str,
        max_items: u32,
        fields: Vec<Field<'a>>,
        total: Field<'a>,
    },
    CursorPage(Box<cursor::CursorOutput<'a>>),
}

#[derive(Serialize)]
struct InputField<'a> {
    #[serde(flatten)]
    field: Field<'a>,
    optional: bool,
}

#[derive(Serialize)]
struct Field<'a> {
    name: &'a str,
    #[serde(flatten)]
    value: Value<'a>,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Value<'a> {
    Uuid {
        nullable: bool,
    },
    Text {
        nullable: bool,
        max_length: u32,
    },
    Integer {
        nullable: bool,
        min: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        max: Option<i64>,
    },
    Version {
        nullable: bool,
    },
    Boolean {
        nullable: bool,
    },
    DateOnly {
        nullable: bool,
    },
    TimeOnly {
        nullable: bool,
    },
    LocalDateTime {
        nullable: bool,
    },
    Instant {
        nullable: bool,
    },
    Decimal {
        nullable: bool,
        precision: u16,
        scale: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        currency: Option<&'a str>,
    },
    Currency {
        nullable: bool,
    },
    Enum {
        nullable: bool,
        values: Vec<&'a str>,
    },
    Int64 {
        nullable: bool,
        min: &'static str,
    },
}

pub(super) fn public_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        && !matches!(name, "constructor" | "prototype")
}

fn key_name<'a>(model: &Model, key: &'a Assignment) -> Result<&'a str, String> {
    if !public_name(&key.input)
        || !model
            .fields
            .iter()
            .any(|f| f.name == key.field && f.kind == FieldKind::PrimaryKey && !f.nullable)
    {
        return Err("输入必须直接来自查询模型的必填主键，且具备安全的公开名称".into());
    }
    Ok(&key.input)
}

fn reject_conditional_keys(model: &Model) -> Result<(), String> {
    if model.unique.iter().any(|group| group.predicate.is_some()) {
        return Err("含条件唯一约束的模型仅支持按本表主键升序限量的直接读取".into());
    }
    Ok(())
}

// 行数由 limit 限定，顺序只依赖本表主键。条件唯一不参与查询或唯一性推导。
fn limited_by_primary_key(model: &Model, query: &BoundedQuery) -> bool {
    let [order] = query.order_by.as_slice() else {
        return false;
    };
    matches!(query.bound, ReadBound::Limit { .. })
        && order.direction == Direction::Asc
        && order.field.via.is_none()
        && order.field.model == model.name
        && model
            .fields
            .iter()
            .any(|f| f.name == order.field.field && f.kind == FieldKind::PrimaryKey && !f.nullable)
}

fn text_length(field: &nowui_ir::Field) -> Result<u32, String> {
    field
        .max_length
        .filter(|n| (1..=4096).contains(n))
        .ok_or("缺少可核实的文本长度上限".into())
}

// 一次核完所有输出路径，父行与预览各自消费对应的完整路径。
fn approved_output<T>(
    scope: &Selection,
    select: impl FnOnce(&mut HashSet<&str>) -> Result<T, String>,
) -> Result<T, String> {
    let mut paths: HashSet<_> = scope.output.iter().map(String::as_str).collect();
    if paths.len() != scope.output.len() {
        return Err("批准的输出路径重复".into());
    }
    let output = select(&mut paths)?;
    if !paths.is_empty() {
        return Err("批准范围含合同未声明的输出路径".into());
    }
    Ok(output)
}

fn fields<'a>(
    projection: &'a [Projection],
    result: &str,
    paths: &mut HashSet<&str>,
    resolve: impl Fn(&FieldRef) -> Result<&'a nowui_ir::Field, String>,
) -> Result<Vec<Field<'a>>, String> {
    if !(1..=32).contains(&projection.len()) {
        return Err("结果投影需要 1 至 32 个字段".into());
    }
    // 币种可以声明在金额之后。先核准每列来源，再按原字段身份找到唯一公开名。
    let mut sources = Vec::with_capacity(projection.len());
    let mut currencies = HashMap::new();
    for column in projection {
        let name = column.name.as_str();
        let path = format!("{result}.{name}");
        if !public_name(name) {
            return Err("输出别名不安全".into());
        }
        if !paths.remove(path.as_str()) {
            return Err(format!("输出路径 {path} 重复或不在本版批准范围"));
        }
        let field = resolve(&column.field)?;
        if column.field.via.is_some()
            && matches!(
                field.kind,
                FieldKind::Reference
                    | FieldKind::Instant
                    | FieldKind::CreatedAt
                    | FieldKind::UpdatedAt
                    | FieldKind::Decimal
                    | FieldKind::Currency
            )
        {
            return Err(format!("输出 {path} 仅支持本表直接投影"));
        }
        if field.kind == FieldKind::Currency && currencies.insert(field.id.as_str(), name).is_some()
        {
            return Err(format!("输出 {path} 的原币种字段已有其他公开名"));
        }
        sources.push((name, field));
    }
    let mut fields = Vec::with_capacity(sources.len());
    for (name, field) in sources {
        let value = public_value(field, &currencies, None)
            .map_err(|reason| format!("输出 {result}.{name} {reason}"))?;
        fields.push(Field { name, value });
    }
    Ok(fields)
}

fn public_value<'a>(
    field: &'a nowui_ir::Field,
    currencies: &HashMap<&str, &'a str>,
    rule: Option<&nowui_ir::InputConstraint>,
) -> Result<Value<'a>, String> {
    let nullable = rule.and_then(|r| r.nullable).unwrap_or(field.nullable);
    Ok(match field.kind {
        FieldKind::PrimaryKey if !nullable => Value::Uuid { nullable },
        FieldKind::Reference => Value::Uuid { nullable },
        FieldKind::Text => Value::Text {
            nullable,
            max_length: rule
                .and_then(|r| r.max_length)
                .unwrap_or(text_length(field)?),
        },
        FieldKind::Integer => {
            let (min, max) = crate::model::integer_bounds(field).map_err(|e| e.message)?;
            let min = rule.and_then(|r| r.min).unwrap_or(min);
            let max = rule.and_then(|r| r.max).unwrap_or(max);
            Value::Integer {
                nullable,
                min,
                max: (max < MAX_SAFE_INTEGER).then_some(max),
            }
        }
        FieldKind::Boolean => Value::Boolean { nullable },
        FieldKind::Version if !nullable => Value::Version { nullable },
        FieldKind::DateOnly => Value::DateOnly { nullable },
        FieldKind::TimeOnly => Value::TimeOnly { nullable },
        FieldKind::LocalDateTime => Value::LocalDateTime { nullable },
        FieldKind::Instant | FieldKind::CreatedAt | FieldKind::UpdatedAt => {
            Value::Instant { nullable }
        }
        FieldKind::Enum => Value::Enum {
            nullable,
            values: crate::model::enum_keys(field),
        },
        FieldKind::Int64 => Value::Int64 {
            nullable,
            min: "-9223372036854775808",
        },
        FieldKind::Currency => Value::Currency { nullable },
        FieldKind::Decimal => {
            let spec = field.decimal.as_ref().ok_or("缺少小数精度")?;
            let currency = if let Some(binding) = &spec.currency {
                let alias = currencies
                    .get(binding.field_id.as_str())
                    .ok_or("缺少同一行的原币种投影")?;
                Some(*alias)
            } else {
                None
            };
            Value::Decimal {
                nullable,
                precision: spec.precision,
                scale: spec.scale,
                currency,
            }
        }
        _ => return Err("尚不支持此输出字段类型".into()),
    })
}

pub(super) fn bounded<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    query: &'a BoundedQuery,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    if !query.valid_on_missing(&op.span, &op.execute, &op.service_calls) {
        return Err("未命中错误的声明、判空和返回位置须属于本次单行读取".into());
    }
    let provider = op
        .service_calls
        .last()
        .map_or(&op.module_id, |call| &call.module_id);
    let model = plan
        .models
        .iter()
        .find(|m| &m.module_id == provider && m.name == query.model)
        .ok_or("查询模型来源与实际提供方不符")?;
    let (input, max_items) = match &query.bound {
        ReadBound::UniqueOne { .. } | ReadBound::UniqueSet { .. } => {
            return Err("暂不提供按唯一组合读取的客户端候选".into());
        }
        ReadBound::One { key } => (
            Input::Uuid {
                name: key_name(model, key)?,
            },
            None,
        ),
        ReadBound::KeySet {
            key,
            min_items,
            max_items,
        } => (
            Input::UuidArray {
                name: key_name(model, key)?,
                min_items: *min_items,
                max_items: *max_items,
            },
            Some(*max_items),
        ),
        ReadBound::Limit { limit, .. } => (Input::None, Some(*limit)),
    };
    if !op.service_calls.is_empty() || !limited_by_primary_key(model, query) {
        reject_conditional_keys(model)?;
    }
    for term in &query.order_by {
        let field = crate::predicate::direct(model, &term.field).map_err(|e| e.message)?;
        if field.nullable {
            return Err("当前不交付按可空字段排序的列表候选".into());
        }
    }
    let matches = match (&input, scope.input.as_slice()) {
        (Input::None, []) => true,
        (Input::Uuid { name } | Input::UuidArray { name, .. }, [path]) => name == path,
        _ => false,
    };
    if !matches {
        return Err("批准的输入路径与请求合同不符".into());
    }
    // 公开有效上限，不把响应容器容量误当作查询允许返回的条数。
    match (max_items, query.result_max_items) {
        (None, None) => {}
        (Some(rows), Some(capacity)) if (1..=100).contains(&rows) && rows <= capacity => {}
        _ => return Err("查询上限与响应合同不一致".into()),
    }
    let name = &query.result;
    let fields = approved_output(scope, |paths| {
        direct_fields(model, &query.projection, name, paths)
    })?;
    let output = match max_items {
        Some(max_items) => Output::List {
            name,
            max_items,
            fields,
        },
        None if query.on_missing.is_some() => Output::Object { name, fields },
        None => Output::NullableObject { name, fields },
    };
    let mut candidate = contract(op, Kind::Query, input, output);
    if let Some(missing) = &query.on_missing {
        candidate.errors.push(&missing.code);
    }
    Ok(candidate)
}

fn direct_fields<'a>(
    model: &'a Model,
    projection: &'a [Projection],
    name: &str,
    paths: &mut HashSet<&str>,
) -> Result<Vec<Field<'a>>, String> {
    if !public_name(name) {
        return Err("公开结果名不安全".into());
    }
    fields(projection, name, paths, |source| {
        if source.model != model.name || source.via.is_some() {
            return Err("只支持同一模型的直接投影".into());
        }
        model
            .fields
            .iter()
            .find(|f| f.name == source.field)
            .ok_or("找不到输出字段来源".into())
    })
}

fn contract<'a>(
    op: &'a Operation,
    kind: Kind,
    input: Input<'a>,
    output: Output<'a>,
) -> Contract<'a> {
    let mut errors = vec![
        "INVALID_INPUT",
        "LIMIT",
        "FORBIDDEN",
        "BUILD_MISMATCH",
        "DATABASE_UNVERIFIED",
        "OVERLOADED",
        "EXECUTION_FAILED",
    ];
    if matches!(kind, Kind::Command { .. }) {
        errors.extend(["CONFLICT", "COMMIT_UNKNOWN"]);
    }
    Contract {
        operation_id: &op.id,
        name: &op.name,
        kind,
        input,
        output,
        errors,
    }
}
