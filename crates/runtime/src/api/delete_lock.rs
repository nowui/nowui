//! 只核对本构建已装配的写入口。批准来自受限配置，不从锁声明推导。
use std::collections::{HashMap, HashSet};
use std::path::Path;

use nowui_ir::{Action, ApiPlan, Delete, DeleteLock, Field, FieldKind, LockMode, Model, Operation};
use serde::{Deserialize, Serialize};

use super::{Error, Result, field, input, model, primary_key, setup::valid_name};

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
}

pub(super) struct Relation<'a> {
    pub foreign: &'a Field,
    pub parent: &'a Model,
    pub key: &'a Field,
}

impl<'a> Relation<'a> {
    pub fn resolve(plan: &'a ApiPlan, child: &'a Model, lock: &DeleteLock) -> Result<Self> {
        let foreign = field(child, &lock.foreign_key.field)?;
        let parent = model(plan, &lock.key.model)?;
        let key = primary_key(parent)?;
        if lock.foreign_key.model != child.name
            || lock.foreign_key.via.is_some()
            || foreign.kind != FieldKind::Reference
            || foreign.nullable
            || foreign.references.as_ref() != Some(&parent.name)
            || child.module_id != parent.module_id
            || lock.key.via.is_some()
            || lock.key.field != key.name
            || key.nullable
            || lock.input != foreign.name
        {
            return Err(Error::Plan);
        }
        Ok(Self {
            foreign,
            parent,
            key,
        })
    }
}

fn check_declaration(
    op: &Operation,
    delete: &Delete,
    lock: &DeleteLock,
    manifest: &str,
) -> Result<()> {
    let id = input::key(&lock.id).map_err(|_| Error::Plan)?;
    if id.get_version_num() != 4
        || id.get_variant() != uuid::Variant::RFC4122
        || !valid_name(&lock.name)
        || !valid_name(&lock.slot)
        || !valid_name(&lock.key_name)
        || lock.input == delete.key.input
        || lock.input == delete.version.input
        || Path::new(manifest).with_file_name("locks.ts") != Path::new(&lock.declaration_span.file)
        || delete.invalid_lock_span(&op.span, &op.execute).is_some()
    {
        return Err(Error::Plan);
    }
    Ok(())
}

pub(super) fn validate(plan: &ApiPlan, approvals: &[DeleteLockApproval]) -> Result<()> {
    let mut locked = plan
        .operations
        .iter()
        .filter_map(|op| match &op.action {
            Action::Delete(delete) => Some((op, delete, delete.lock.as_deref()?)),
            _ => None,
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
        if modules.insert(&package.id, &package.manifest).is_some() {
            return Err(Error::Plan);
        }
    }
    let mut ids: HashSet<_> = modules.keys().copied().collect();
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
    for (op, delete, lock) in locked {
        let manifest = modules.get(&op.module_id).ok_or(Error::Plan)?;
        check_declaration(op, delete, lock, manifest)?;
        let definition = (
            &op.module_id,
            &lock.name,
            &lock.key_name,
            &lock.key,
            &lock.declaration_span,
        );
        if let Some(previous) = definitions.insert(&lock.id, definition) {
            if previous != definition {
                return Err(Error::Plan);
            }
        } else if !ids.insert(&lock.id) || !names.insert((&op.module_id, &lock.name)) {
            return Err(Error::Plan);
        }

        let approval = pending.remove(&op.id).ok_or(Error::Plan)?;
        let table = model(plan, &delete.model)?;
        let relation = Relation::resolve(plan, table, lock)?;
        if approval.lock_id != lock.id
            || approval.mode != lock.mode
            || approval.model_id != table.id
            || approval.foreign_key_id != relation.foreign.id
            || approval.parent_model_id != relation.parent.id
            || approval.parent_key_id != relation.key.id
        {
            return Err(Error::Plan);
        }
    }
    if !pending.is_empty() || plan.delete_lock_conflict().is_some() {
        return Err(Error::Plan);
    }
    Ok(())
}
