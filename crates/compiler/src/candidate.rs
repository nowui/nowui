//! 从同一份正式计划裁取候选。批准范围由构建侧提供，不能作为运行时授权。
use crate::{
    Diagnostic, Failure, diagnostic::error, digest, model::has_current_system_fields, valid_digest,
};
use nowui_ir::{Action, ApiPlan, Operation, Package, SourceSpan, uuid_v4};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

mod approval;
mod authentication;
mod contract;
pub use approval::receipt::{
    ReceiptApproval, ReceiptCapability, ReceiptCheck, ReceiptHistory, project_with_receipts,
};
pub use approval::{Approval, project_approved};
pub use authentication::{
    AuthenticationRoot, AuthenticationSource, approved_authentication_source, authentication_source,
};
use contract::Contract;

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Target {
    Web,
    App,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scope {
    provider_application_id: String,
    consumer_project_id: String,
    target: Target,
    build_id: String,
    operations: Vec<Selection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    operation_id: String,
    #[serde(default)]
    kind: SelectionKind,
    input: Vec<String>,
    #[serde(default, deserialize_with = "approved_branches")]
    branches: Option<[BranchSelection; 2]>,
    output: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BranchSelection {
    name: String,
    input: Vec<String>,
}

// 只有互斥命令有此项。显式 null 或空数组不能当作省略。
fn approved_branches<'de, D: serde::Deserializer<'de>>(
    data: D,
) -> Result<Option<[BranchSelection; 2]>, D::Error> {
    <[BranchSelection; 2]>::deserialize(data).map(Some)
}

// 读取范围沿用原格式。只接受明确写出的命令标记，不能从名称或路径升级权限。
#[derive(Default, Deserialize, PartialEq)]
#[serde(try_from = "String")]
enum SelectionKind {
    #[default]
    Query,
    Command,
}

impl TryFrom<String> for SelectionKind {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "command" => Ok(Self::Command),
            _ => Err("只有命令批准可以指定 kind，且值必须是字符串 command"),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate<'a> {
    pub(crate) format_version: u32,
    pub(crate) candidate_id: String,
    pub(crate) provider_application_id: &'a str,
    pub(crate) consumer_project_id: &'a str,
    pub(crate) target: &'a Target,
    build_id: &'a str,
    pub(crate) max_request_bytes: u32,
    pub(crate) max_response_bytes: u32,
    pub(crate) operations: Vec<Contract<'a>>,
}

fn module_root(module: &Package) -> Result<&str, &'static str> {
    module
        .manifest
        .strip_suffix("package.json")
        .ok_or("缺少模块清单来源")
}

fn declared_target(root: &str, span: &SourceSpan) -> Option<Target> {
    let file = span.file.strip_prefix(root)?;
    if file.starts_with("api/web/") {
        Some(Target::Web)
    } else if file.starts_with("api/app/") {
        Some(Target::App)
    } else {
        None
    }
}

fn check_target(plan: &ApiPlan, op: &Operation, target: &Target) -> Result<(), String> {
    let group =
        crate::assembly::selected_group(&plan.assembly, op).ok_or("操作未由提供方应用选用")?;
    // 文件来源已逐组检查，逐项只核根身份与目标端。
    let module = plan
        .assembly
        .modules
        .iter()
        .find(|m| m.id == group.module_id)
        .ok_or("没有操作所属模块")?;
    if declared_target(module_root(module)?, &op.span) != Some(*target) {
        return Err("操作的声明目标与批准目标不符".into());
    }
    Ok(())
}

fn check_scope(plan: &ApiPlan, scope: &Scope) -> Result<(), &'static str> {
    if scope.provider_application_id != plan.assembly.application.id
        || scope.build_id != plan.build_id
    {
        return Err("批准范围与提供方应用或构建版本不符");
    }
    if !uuid_v4(&scope.consumer_project_id)
        || scope.consumer_project_id != scope.consumer_project_id.to_ascii_lowercase()
    {
        return Err("须显式指定消费工程的规范小写 UUIDv4");
    }
    if scope.operations.is_empty() {
        return Err("未提供获准操作");
    }
    Ok(())
}

fn reject_receipt(_: &Operation) -> Result<(), &'static str> {
    Err("回执命令缺少独立核对能力和授权，禁止交付")
}

fn requires_receipt(action: &Action) -> bool {
    matches!(
        action,
        Action::Create(_)
            | Action::Command(nowui_ir::Command {
                recovery: Some(_),
                ..
            })
    )
}

fn check_scope_groups(
    plan: &ApiPlan,
    scope: &Scope,
    approved: &HashMap<&str, &Selection>,
    require_complete: bool,
) -> Result<(), Box<Diagnostic>> {
    let assembly = &plan.assembly;
    let app = &assembly.application.span;
    let files = crate::diagnostic::source_files(assembly);
    let mut missing = None;
    let mut found = 0;
    for group in &assembly.groups {
        let Some(site) = &group.selected_at else {
            continue;
        };
        if !group
            .members
            .iter()
            .any(|m| approved.contains_key(m.id.as_str()))
        {
            continue;
        }
        let module = assembly
            .check_group_source(group)
            .map_err(|(span, reason)| error(span, reason))?;
        if !require_complete {
            continue;
        }
        let root = module_root(module).map_err(|message| error(site, message))?;
        if !files.contains(group.span.file.as_str()) || !group.span.file.starts_with(root) {
            return Err(error(site, "无法核实选用集合的模块来源"));
        }
        for member in &group.members {
            let declaration = &member.declaration;
            let target = declared_target(root, declaration)
                .filter(|_| files.contains(declaration.file.as_str()))
                .ok_or_else(|| error(&member.span, "无法由所属模块的真实声明核实操作目标"))?;
            let selected = approved.contains_key(member.id.as_str());
            if selected != (target == scope.target) && (selected || missing.is_none()) {
                let mut problem = if selected {
                    error(&member.span, "操作的声明目标与批准目标不符")
                } else {
                    error(&member.span, "批准范围缺少该集合在本端的必需成员")
                };
                problem.suggestion =
                    "核对本次目标和同版集合的完整批准范围，不能从其他范围补齐。".into();
                problem.related.push(*error(declaration, "操作在此声明"));
                problem.related.push(*error(site, "应用在此选用集合"));
                // 错端批准优先指向实际引入的成员，避免先遇到缺项时误导为补权。
                if selected {
                    return Err(problem);
                }
                missing.get_or_insert(problem);
            }
            found += usize::from(selected);
        }
    }
    if require_complete && found != approved.len() {
        return Err(error(app, "批准范围含未选用或不存在的操作"));
    }
    if let Some(problem) = missing {
        return Err(problem);
    }
    Ok(())
}

/// 同一份已重读计划和批准范围必须同时满足集合与逐项合同。发布资格由宿主另核。
pub fn project<'a>(plan: &'a ApiPlan, scope: &'a Scope) -> Result<Candidate<'a>, Failure> {
    let selections = selections(plan, scope)?;
    check_scope_groups(plan, scope, &selections, true)
        .map_err(|d| Failure::invalid_plan(plan, *d))?;
    project_members(plan, scope, selections, reject_receipt)
}

/// 仅用于离线试编与差异核对，允许单独检查集合中的部分操作。
pub fn project_offline<'a>(plan: &'a ApiPlan, scope: &'a Scope) -> Result<Candidate<'a>, Failure> {
    let selections = selections(plan, scope)?;
    check_scope_groups(plan, scope, &selections, false)
        .map_err(|d| Failure::invalid_plan(plan, *d))?;
    project_members(plan, scope, selections, reject_receipt)
}

fn selections<'a>(
    plan: &ApiPlan,
    scope: &'a Scope,
) -> Result<HashMap<&'a str, &'a Selection>, Failure> {
    let invalid =
        |message| Failure::invalid_plan(plan, *error(&plan.assembly.application.span, message));
    if plan.requires_protection() {
        return Err(invalid("受保护计划尚不支持客户端候选"));
    }
    check_scope(plan, scope).map_err(invalid)?;
    for model in &plan.models {
        if !has_current_system_fields(model) {
            return Err(Failure::invalid_plan(
                plan,
                *error(
                    &model.span,
                    format!(
                        "{} 的系统字段须在模型末尾依次为 version、createdAt、updatedAt，源码位置须与模型一致",
                        model.name
                    ),
                ),
            ));
        }
    }
    let mut selected = HashMap::new();
    for selection in &scope.operations {
        if selected
            .insert(selection.operation_id.as_str(), selection)
            .is_some()
        {
            return Err(invalid("批准范围重复列出了同一操作"));
        }
    }
    Ok(selected)
}

fn check_export_name<'a>(names: &mut HashSet<&'a str>, name: &'a str) -> Result<(), &'static str> {
    if matches!(
        name,
        "request" | "InputOf" | "OutputOf" | "ErrorOf" | "isApiError" | "default" | "then"
    ) || !contract::public_name(name)
        || !names.insert(name)
    {
        return Err("公开操作名冲突或不能安全导出");
    }
    Ok(())
}

fn project_members<'a>(
    plan: &'a ApiPlan,
    scope: &'a Scope,
    mut selections: HashMap<&str, &'a Selection>,
    mut verify_receipt: impl FnMut(&Operation) -> Result<(), &'static str>,
) -> Result<Candidate<'a>, Failure> {
    // 依正式计划顺序交付。批准清单调序不改变候选版本。
    let mut operations = Vec::new();
    let mut names = HashSet::new();
    for op in &plan.operations {
        let Some(selection) = selections.remove(op.id.as_str()) else {
            continue;
        };
        if requires_receipt(&op.action) {
            verify_receipt(op)
                .map_err(|reason| Failure::invalid_plan(plan, *error(&op.span, reason)))?;
        }
        let operation = project_member(plan, op, &scope.target, selection, &mut names)
            .map_err(|message| Failure::invalid_plan(plan, *error(&op.span, message)))?;
        operations.push(operation);
    }
    if !selections.is_empty() {
        return Err(Failure::invalid_plan(
            plan,
            *error(
                &plan.assembly.application.span,
                "批准范围含未选用或不存在的操作",
            ),
        ));
    }

    let mut candidate = Candidate {
        format_version: 1,
        candidate_id: String::new(),
        provider_application_id: &scope.provider_application_id,
        consumer_project_id: &scope.consumer_project_id,
        target: &scope.target,
        build_id: &plan.build_id,
        max_request_bytes: plan.max_request_bytes,
        max_response_bytes: 256 * 1024,
        operations,
    };
    candidate.candidate_id = digest(&candidate).map_err(Failure::tool)?;
    Ok(candidate)
}

fn project_member<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    target: &Target,
    selection: &'a Selection,
    names: &mut HashSet<&'a str>,
) -> Result<Contract<'a>, String> {
    if op.access.is_some() {
        return Err("带访问例外的操作尚不支持客户端候选".into());
    }
    check_target(plan, op, target)?;
    check_export_name(names, &op.name)?;
    if selection.branches.is_some() && !matches!(op.action, Action::VariantCommand(_)) {
        return Err("只有互斥命令可以逐支批准输入".into());
    }
    let command = matches!(
        op.action,
        Action::Command(_)
            | Action::Create(_)
            | Action::Delete(_)
            | Action::VariantCommand(_)
            | Action::CollectionSave(_)
    );
    if command && selection.kind != SelectionKind::Command {
        return Err("命令须在本次批准中显式指定 kind 为 command".into());
    }
    if !command && selection.kind == SelectionKind::Command {
        return Err("命令批准不能用于查询".into());
    }
    let operation = match &op.action {
        Action::BoundedQuery(q) => contract::bounded(plan, op, q, selection)?,
        Action::CollectionSave(_) => return Err("当前候选不支持整组保存".into()),
        Action::CollectionQuery(_) => return Err("当前候选不支持整组读取".into()),
        Action::Query(q) if op.service_calls.is_empty() => contract::page(plan, op, q, selection)?,
        Action::GroupedQuery(q) if op.service_calls.is_empty() => {
            contract::cursor(plan, op, q, selection)?
        }
        Action::AggregateQuery(q) if op.service_calls.is_empty() => {
            contract::totals(plan, op, q, selection)?
        }
        Action::TotalQuery(_) => return Err("当前候选不支持无分组总计".into()),
        Action::Create(create) => contract::create(plan, op, create, selection)?,
        Action::Command(update) => contract::update(plan, op, update, selection)?,
        Action::Delete(delete) => contract::delete(plan, op, delete, selection)?,
        Action::VariantCommand(variant) => contract::variant(plan, op, variant, selection)?,
        _ => return Err("当前候选不支持此操作的服务转调".into()),
    };
    Ok(operation)
}
