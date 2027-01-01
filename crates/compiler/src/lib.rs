mod aggregate;
mod assembly;
mod authentication;
mod bounded;
pub mod candidate;
pub mod client;
mod collection;
mod command;
mod command_result;
mod constraint;
mod create;
mod delete_lock;
pub mod diagnostic;
pub mod evolution;
mod grouped;
mod input;
mod model;
pub mod native;
mod predicate;
mod query;
mod service;
pub mod static_page;
mod total;
mod variant;

use nowui_ir::{ApiPlan, Field, InputConstraint, Model, SourceSpan, digest};
use std::collections::{HashMap, HashSet};

use diagnostic::error;
pub use diagnostic::{Diagnostic, Failure};

type Result<T> = std::result::Result<T, Box<Diagnostic>>;

struct Catalog<'a> {
    models: HashMap<&'a str, &'a Model>,
    contracts: HashMap<&'a str, &'a input::Contract>,
    locks: HashMap<&'a str, &'a input::LockDefinition>,
}

impl Catalog<'_> {
    fn model(&self, name: &str, span: &SourceSpan) -> Result<&Model> {
        self.models
            .get(name)
            .copied()
            .ok_or_else(|| error(span, format!("{name} 不是当前程序的模型")))
    }

    fn contract(&self, name: &str, factory: &str, span: &SourceSpan) -> Result<&input::Contract> {
        self.contracts
            .get(name)
            .copied()
            .filter(|contract| contract.factory == factory)
            .ok_or_else(|| error(span, format!("{name} 必须由 {factory} 声明")))
    }
}

fn valid_digest(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 63 && !name.contains('\0')
}

fn check_declared_error(code: &str) -> std::result::Result<(), &'static str> {
    if !nowui_ir::valid_declared_error(code) {
        return Err(
            "错误码须以大写英文字母开头，仅含大写英文字母、数字或下划线，最多 63 字节且不能占用框架错误码",
        );
    }
    Ok(())
}

fn field<'a>(model: &'a Model, name: &str, span: &SourceSpan) -> Result<&'a Field> {
    model
        .fields
        .iter()
        .find(|field| field.name == name)
        .ok_or_else(|| error(span, format!("模型 {} 没有字段 {name}", model.name)))
}

impl input::Operation {
    fn request(&self) -> Result<&str> {
        self.request
            .as_deref()
            .ok_or_else(|| error(&self.span, "缺少请求合同"))
    }
}

impl input::Contract {
    fn parameter(&self, name: &str, span: &SourceSpan) -> Result<&input::Parameter> {
        self.fields
            .iter()
            .find(|field| field.name == name)
            .ok_or_else(|| error(span, format!("请求 {} 没有声明 {name}", self.name)))
    }

    fn check_used(&self, used: &HashSet<&String>) -> Result<()> {
        for field in &self.fields {
            if !used.contains(&field.name) {
                return Err(error(
                    &field.span,
                    format!("请求字段 {} 没有对应的用途", field.name),
                ));
            }
        }
        Ok(())
    }
}

impl input::Parameter {
    /// 先由 check_source 核实原列，再按实际使用顺序保留请求声明。
    fn record_protection(
        &self,
        field: &Field,
        inputs: &mut Vec<nowui_ir::ProtectedInput>,
    ) -> Result<()> {
        if field.sensitive.is_some() {
            let source = self
                .source
                .as_ref()
                .ok_or_else(|| error(&self.span, "需要受保护的原列"))?;
            inputs.push(nowui_ir::ProtectedInput {
                field_id: field.id.clone(),
                input: self.name.clone(),
                span: self.span.clone(),
                source_span: source.span.clone(),
            });
        }
        Ok(())
    }

    fn check_source(
        &self,
        field: &Field,
        model: &str,
        optional: bool,
        span: &SourceSpan,
    ) -> Result<Option<Box<InputConstraint>>> {
        let source = self
            .source
            .as_ref()
            .ok_or_else(|| error(span, "需要普通字段输入"))?;
        if source.via.is_some()
            || source.via_model.is_some()
            || source.model != model
            || source.field != field.name
        {
            return Err(error(
                if self.constraint.is_some() || field.sensitive.is_some() {
                    &source.span
                } else {
                    span
                },
                format!("输入 {} 必须来自 {model}.{}", self.name, field.name),
            ));
        }
        if self.optional != optional {
            return Err(error(
                &self.span,
                "条件和增量写入字段须可选，主键与旧版本须必填",
            ));
        }
        let Some(rule) = &self.constraint else {
            return Ok(None);
        };
        let constraint = Box::new(InputConstraint {
            field_id: field.id.clone(),
            source_span: source.span.clone(),
            span: rule.span.clone(),
            max_length: rule.max_length,
            min: rule.min,
            max: rule.max,
            nullable: rule.nullable,
        });
        constraint::check(field, &constraint)?;
        Ok(Some(constraint))
    }
}

fn validate(input: &input::Input) -> Result<ApiPlan> {
    assembly::validate(input).map_err(|mut error| {
        let protected = input.modules.iter().any(|module| {
            module
                .operations
                .iter()
                .any(|op| matches!(op.action, input::Action::Authentication(_)))
                || module
                    .models
                    .iter()
                    .flat_map(|m| &m.fields)
                    .any(|f| f.sensitive.is_some())
                || module.contracts.iter().flat_map(|c| &c.fields).any(|f| {
                    matches!(
                        f.computed,
                        Some(
                            input::Computed::Masked { .. }
                                | input::Computed::Password { .. }
                                | input::Computed::VerificationCode { .. }
                                | input::Computed::VerificationId { .. }
                        )
                    )
                })
        });
        if protected {
            error.omit_details();
        }
        error
    })
}

/// 编辑器交付的草稿也沿用正式编译的语义检查，只返回诊断。
pub fn check(source: &[u8]) -> std::result::Result<Vec<Diagnostic>, String> {
    let input: input::Input =
        serde_json::from_slice(source).map_err(|_| "前端数据无效".to_owned())?;
    Ok(validate(&input).err().map(|d| *d).into_iter().collect())
}

/// 接收同版 TypeScript 前端的声明事实。校验失败不产生可执行计划。
pub fn compile(source: &[u8]) -> std::result::Result<ApiPlan, Failure> {
    let input: input::Input =
        serde_json::from_slice(source).map_err(|_| Failure::tool("前端数据无效"))?;
    let mut plan = validate(&input).map_err(|diagnostic| {
        let lines = diagnostic
            .span
            .as_ref()
            .and_then(|span| input.line_starts.get(&span.file))
            .map(Vec::as_slice)
            .unwrap_or_default();
        Failure::source(*diagnostic, lines)
    })?;
    plan.build_id = plan.compute_build_id().map_err(Failure::tool)?;
    Ok(plan)
}

pub fn read_plan(bytes: &[u8]) -> std::result::Result<ApiPlan, Failure> {
    read_plan_for_consumer(bytes, None)
}

fn read_plan_for_consumer(
    bytes: &[u8],
    consumer: Option<&str>,
) -> std::result::Result<ApiPlan, Failure> {
    let (plan, mut ids) = parse_plan(bytes).map_err(Failure::configuration)?;
    let invalid = |d: Box<Diagnostic>| Failure::invalid_plan(&plan, *d);
    plan.check_access()
        .map_err(|(span, reason)| invalid(error(span, reason)))?;
    plan.check_recovery()
        .map_err(|(span, reason)| invalid(error(span, reason)))?;
    plan.check_protection()
        .map_err(|(span, reason)| invalid(error(span, reason)))?;
    command_result::check_plan(&plan).map_err(invalid)?;
    constraint::check_plan(&plan).map_err(invalid)?;
    delete_lock::check_coverage(&plan).map_err(invalid)?;
    // 模型、字段、工程、操作和锁共享身份空间，未选集合的成员也不能占用已有身份。
    assembly::check_selection(&plan, &mut ids).map_err(invalid)?;
    // 同一工程可以消费自己的应用，但不能占用其他声明的永久身份。
    if let Some(id) = consumer
        && id != plan.assembly.project.id
        && ids.contains(id)
    {
        return Err(Failure::configuration("消费工程身份与提供方声明冲突"));
    }
    delete_lock::check_plan(&plan, ids).map_err(invalid)?;
    Ok(plan)
}

fn parse_plan(bytes: &[u8]) -> std::result::Result<(ApiPlan, HashSet<String>), String> {
    let mut plan: ApiPlan =
        serde_json::from_slice(bytes).map_err(|e| diagnostic::json_error("计划", e))?;
    plan.verify_build_id()?;
    let ids = model::check_plan(&plan).map_err(|diagnostic| diagnostic.message)?;
    for op in &plan.operations {
        let model = |name: &str| {
            plan.models
                .iter()
                .find(|m| m.module_id == op.module_id && m.name == name)
        };
        match &op.action {
            nowui_ir::Action::Query(query) => {
                query::check_plan(op, query, model).map_err(|diagnostic| diagnostic.message)?;
            }
            nowui_ir::Action::BoundedQuery(query) => {
                bounded::check_plan(&plan, op, query).map_err(|diagnostic| diagnostic.message)?;
            }
            nowui_ir::Action::CollectionSave(_) => {
                plan.collection_save_relation(op).map_err(|(_, msg)| msg)?;
            }
            nowui_ir::Action::CollectionQuery(_) => {
                plan.collection_relation(op)
                    .map_err(|(_, message)| message)?;
            }
            nowui_ir::Action::AggregateQuery(query) => {
                let source = model(&query.model).ok_or("找不到分组限量的来源模型")?;
                aggregate::check_sources(source, query).map_err(|diagnostic| diagnostic.message)?;
            }
            nowui_ir::Action::TotalQuery(query) => {
                if !op.service_calls.is_empty()
                    || assembly::selected_group(&plan.assembly, op).is_none()
                {
                    return Err("无分组总计须由已选根操作直接执行".into());
                }
                let source = model(&query.model).ok_or("找不到本模块的总计来源模型")?;
                total::check_sources(source, query, &op.span, &op.execute)
                    .map_err(|diagnostic| diagnostic.message)?;
            }
            nowui_ir::Action::GroupedQuery(group) => {
                check_declared_error(&group.missing_error)?;
                let parent = model(&group.model).ok_or("找不到分组查询的父模型")?;
                let child = model(&group.child_model).ok_or("找不到分组查询的子模型")?;
                grouped::check_sources(parent, child, group).map_err(|d| d.message)?;
            }
            _ => {}
        }
    }
    Ok((plan, ids))
}
