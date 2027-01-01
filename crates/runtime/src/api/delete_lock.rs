//! 只核对本构建已装配的写入口。批准来自受限配置，不从锁声明推导。
use std::collections::{HashMap, HashSet};
use std::path::Path;

use nowui_ir::{Action, ApiPlan, LockMode, Operation, Relation};
use serde::{Deserialize, Deserializer, Serialize};

use super::{Error, Result, input, model, setup::valid_name};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteLockApproval {
    operation_id: String,
    lock_id: String,
    mode: LockMode,
    model_id: String,
    foreign_key_id: String,
    parent_model_id: String,
    parent_key_id: String,
    #[serde(
        default,
        deserialize_with = "provided_id",
        skip_serializing_if = "Option::is_none"
    )]
    service_id: Option<String>,
    #[serde(
        default,
        deserialize_with = "provided_id",
        skip_serializing_if = "Option::is_none"
    )]
    provider_module_id: Option<String>,
}

// 直接入口省略这两项。显式 null 不能当作未配置。
fn provided_id<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

fn valid_id(text: &str) -> bool {
    input::key(text)
        .is_ok_and(|id| id.get_version_num() == 4 && id.get_variant() == uuid::Variant::RFC4122)
}

impl DeleteLockApproval {
    fn matches_provider(&self, op: &Operation) -> bool {
        match (
            op.service_calls.as_slice(),
            &self.service_id,
            &self.provider_module_id,
        ) {
            ([], None, None) => true,
            ([call], Some(service), Some(provider)) => {
                valid_id(service)
                    && valid_id(provider)
                    && call.service_id.as_ref() == Some(service)
                    && op.provider_id() == provider
            }
            _ => false,
        }
    }
}

pub(super) fn validate(plan: &ApiPlan, approvals: &[DeleteLockApproval]) -> Result<()> {
    let mut locked = plan
        .operations
        .iter()
        .filter(|op| match &op.action {
            Action::Delete(delete) => delete.lock.is_some(),
            Action::CollectionSave(_) => true,
            _ => false,
        })
        .peekable();
    if locked.peek().is_none() && approvals.is_empty() {
        return Ok(());
    }

    let mut pending = HashMap::new();
    for approval in approvals {
        if pending.insert(&approval.operation_id, approval).is_some() {
            return Err(Error::Plan);
        }
    }

    let assembly = &plan.assembly;
    let mut modules = HashMap::new();
    for package in assembly.modules.iter().chain([&assembly.project]) {
        if modules.insert(package.id.as_str(), package).is_some() {
            return Err(Error::Plan);
        }
    }
    let mut ids: HashSet<_> = modules.values().map(|package| &package.id).collect();
    ids.insert(&assembly.application.id);
    for group in &assembly.groups {
        ids.extend(group.members.iter().map(|m| &m.id));
    }
    for op in &plan.operations {
        ids.extend(
            op.service_calls
                .iter()
                .filter_map(|s| s.service_id.as_ref()),
        );
    }
    for table in &plan.models {
        ids.insert(&table.id);
        ids.extend(table.fields.iter().map(|f| &f.id));
    }

    let mut definitions = HashMap::new();
    let mut names = HashSet::new();
    for op in locked {
        // 批准跟随根操作，锁声明与模型跟随实际执行的模块。
        let (id, name, slot, key_name, key, declaration) = match &op.action {
            Action::Delete(delete) => {
                let lock = delete.lock.as_deref().ok_or(Error::Plan)?;
                let approval = pending.remove(&op.id).ok_or(Error::Plan)?;
                let table = model(plan, &delete.model)?;
                let relation = Relation::resolve(plan, table, lock).ok_or(Error::Plan)?;
                if !approval.matches_provider(op)
                    || approval.lock_id != lock.id
                    || approval.mode != lock.mode
                    || approval.model_id != table.id
                    || approval.foreign_key_id != relation.foreign.id
                    || approval.parent_model_id != relation.parent.id
                    || approval.parent_key_id != relation.key.id
                    || lock.input == delete.key.input
                    || lock.input == delete.version.input
                {
                    return Err(Error::Plan);
                }
                (
                    &lock.id,
                    &lock.name,
                    &lock.slot,
                    &lock.key_name,
                    &lock.key,
                    &lock.declaration_span,
                )
            }
            Action::CollectionSave(s) => {
                // 保存有独立批准，但同一把锁在各入口必须指向同一声明。
                let lock = &s.lock;
                (
                    &lock.id,
                    &lock.name,
                    &lock.slot,
                    &lock.key_name,
                    &lock.key,
                    &lock.declaration_span,
                )
            }
            _ => return Err(Error::Plan),
        };
        let module = op.provider_id();
        let manifest = Path::new(&modules.get(module).ok_or(Error::Plan)?.manifest);
        if !valid_id(id)
            || !valid_name(name)
            || !valid_name(slot)
            || !valid_name(key_name)
            || !manifest.ends_with("package.json")
            || manifest.with_file_name("locks.ts") != Path::new(&declaration.file)
        {
            return Err(Error::Plan);
        }
        let definition = (module, name, key_name, key, declaration);
        if let Some(previous) = definitions.insert(id, definition) {
            if previous != definition {
                return Err(Error::Plan);
            }
        } else if !ids.insert(id) || !names.insert((module, name)) {
            return Err(Error::Plan);
        }
    }
    if !pending.is_empty() || plan.delete_lock_conflict().is_some() {
        return Err(Error::Plan);
    }
    Ok(())
}
