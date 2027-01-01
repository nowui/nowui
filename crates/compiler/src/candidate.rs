//! 从同一份正式计划裁取候选。批准范围由构建侧提供，不能作为运行时授权。
use crate::{digest, model::has_current_system_fields};
use nowui_ir::{Action, ApiPlan, Operation, uuid_v4};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

mod contract;
use contract::Contract;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Target {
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

// 先按永久身份、选用成员、实际公开导入确认根操作。目录只核对声明的目标端。
fn check_target(plan: &ApiPlan, op: &Operation, target: &Target) -> Result<(), String> {
    let assembly = &plan.assembly;
    let module = assembly
        .modules
        .iter()
        .find(|m| m.id == op.module_id)
        .ok_or("没有操作所属模块")?;
    let group = crate::assembly::selected_group(assembly, op).ok_or("操作未由提供方应用选用")?;
    let public = assembly.imports.iter().any(|site| {
        let Some(path) = site.specifier.strip_prefix(&module.name) else {
            return false;
        };
        !site.reexport
            && site.consumer_id == assembly.project.id
            && site.provider_id == module.id
            && site.span.file == assembly.application.span.file
            && site.target == group.span.file
            && (path == "/api" || path.starts_with("/api/"))
    });
    if !public {
        return Err("需要应用从所属模块的公开 API 入口直接导入操作集合".into());
    }
    let prefix = module
        .manifest
        .strip_suffix("package.json")
        .ok_or("缺少模块清单来源")?;
    let folder = match target {
        Target::Web => "api/web/",
        Target::App => "api/app/",
    };
    if !op
        .span
        .file
        .strip_prefix(prefix)
        .is_some_and(|file| file.starts_with(folder))
    {
        return Err("操作的声明目标与批准目标不符".into());
    }
    Ok(())
}

pub fn project<'a>(plan: &'a ApiPlan, scope: &'a Scope) -> Result<Candidate<'a>, String> {
    if plan.requires_protection() {
        return Err("受保护计划尚不支持客户端候选".into());
    }
    if scope.provider_application_id != plan.assembly.application.id
        || scope.build_id != plan.build_id
    {
        return Err("批准范围与提供方应用或构建版本不符".into());
    }
    if !uuid_v4(&scope.consumer_project_id)
        || scope.consumer_project_id != scope.consumer_project_id.to_ascii_lowercase()
    {
        return Err("须显式指定消费工程的规范小写 UUIDv4".into());
    }
    if scope.operations.is_empty() {
        return Err("未提供获准操作".into());
    }
    for model in &plan.models {
        if !has_current_system_fields(model) {
            return Err(format!(
                "{} 的系统字段须在模型末尾依次为 version、createdAt、updatedAt，源码位置须与模型一致",
                model.name
            ));
        }
    }
    let mut selections = HashMap::new();
    for selection in &scope.operations {
        if selections
            .insert(&selection.operation_id, selection)
            .is_some()
        {
            return Err("批准范围重复列出了同一操作".into());
        }
    }

    // 依正式计划顺序交付。批准清单调序不改变候选版本。
    let mut operations = Vec::new();
    let mut names = HashSet::from([
        "request",
        "InputOf",
        "OutputOf",
        "ErrorOf",
        "isApiError",
        "then",
    ]);
    for op in &plan.operations {
        let Some(selection) = selections.remove(&op.id) else {
            continue;
        };
        if op.access.is_some() {
            return Err("带访问例外的操作尚不支持客户端候选".into());
        }
        check_target(plan, op, &scope.target)?;
        if !names.insert(&op.name) || !contract::public_name(&op.name) {
            return Err("公开操作名冲突或不能安全导出".into());
        }
        if selection.branches.is_some() && !matches!(op.action, Action::VariantCommand(_)) {
            return Err("只有互斥命令可以逐支批准输入".into());
        }
        if matches!(
            op.action,
            Action::Create(_)
                | Action::Command(nowui_ir::Command {
                    recovery: Some(_),
                    ..
                })
        ) {
            return Err("回执命令缺少独立核对能力和授权，禁止交付".into());
        }
        let command = matches!(
            op.action,
            Action::Command(_)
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
            Action::Query(q) if op.service_calls.is_empty() => {
                contract::page(plan, op, q, selection)?
            }
            Action::GroupedQuery(q) if op.service_calls.is_empty() => {
                contract::cursor(plan, op, q, selection)?
            }
            Action::AggregateQuery(q) if op.service_calls.is_empty() => {
                contract::totals(plan, op, q, selection)?
            }
            Action::TotalQuery(_) => return Err("当前候选不支持无分组总计".into()),
            Action::Command(update) => contract::update(plan, op, update, selection)?,
            Action::Delete(delete) => contract::delete(plan, op, delete, selection)?,
            Action::VariantCommand(variant) => contract::variant(plan, op, variant, selection)?,
            _ => return Err("当前候选不支持此操作的服务转调".into()),
        };
        operations.push(operation);
    }
    if !selections.is_empty() {
        return Err("批准范围含未选用或不存在的操作".into());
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
    candidate.candidate_id = digest(&candidate)?;
    Ok(candidate)
}
