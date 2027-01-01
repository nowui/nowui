//! 只核对上版快照中的锁批准与集合版本保护。两者都不能证明某次请求实际持锁。
use super::Verification;
use nowui_ir::{Action, ApiPlan, LockMode, ModelWrite, Relation};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Role {
    model_id: String,
    foreign_key_id: String,
    parent_model_id: String,
    parent_key_id: String,
}

impl Role {
    fn resolve<'a>(&self, plan: &'a ApiPlan, module: &str) -> Option<Relation<'a>> {
        plan.relation(
            module,
            &self.model_id,
            &self.foreign_key_id,
            &self.parent_model_id,
            &self.parent_key_id,
        )
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct DeleteApproval {
    operation_id: String,
    lock_id: String,
    mode: Option<LockMode>,
    #[serde(flatten)]
    role: Role,
    #[serde(default, deserialize_with = "provided")]
    service_id: Option<String>,
    #[serde(default, deserialize_with = "provided")]
    provider_module_id: Option<String>,
}

// 与批准文件一致，直接调用时省略转调身份，不接受显式 null。
fn provided<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn locks_match(plan: &ApiPlan, approvals: &[DeleteApproval]) -> bool {
    let mut pending = HashMap::new();
    for entry in approvals {
        if pending.insert(&entry.operation_id, entry).is_some() {
            return false;
        }
    }
    for op in &plan.operations {
        let Action::Delete(delete) = &op.action else {
            continue;
        };
        let Some(lock) = &delete.lock else { continue };
        let Some(entry) = pending.remove(&op.id) else {
            return false;
        };
        let provider = op.provider_id();
        let Some(relation) = entry.role.resolve(plan, provider) else {
            return false;
        };
        let call = op.service_calls.first();
        if entry.lock_id != lock.id
            || entry.mode != Some(lock.mode)
            || !relation.matches_lock(lock)
            || entry.service_id.as_deref() != call.and_then(|c| c.service_id.as_deref())
            || entry.provider_module_id.as_deref() != call.map(|_| provider)
        {
            return false;
        }
    }
    pending.is_empty()
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SaveApproval {
    operation_id: String,
    lock_id: String,
    member_field_id: String,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Version {
    module_id: String,
    #[serde(flatten)]
    role: Role,
    operation_ids: Vec<String>,
    #[serde(default, deserialize_with = "provided")]
    save: Option<SaveApproval>,
    new_writes_protected: Option<bool>,
    existing_scopes_validated: Option<bool>,
    differences: Option<Vec<String>>,
}

impl Version {
    fn matches(&self, plan: &ApiPlan) -> bool {
        let Some(relation) = self.role.resolve(plan, &self.module_id) else {
            return false;
        };
        let same_scope = |op: &nowui_ir::Operation, filter: &nowui_ir::UniqueMatch| {
            op.provider_id() == self.module_id && filter.field_id == relation.foreign.id
        };
        for op in &plan.operations {
            match &op.action {
                Action::CollectionQuery(q) if !same_scope(op, &q.filter) => return false,
                Action::CollectionSave(s) if !same_scope(op, &s.filter) => return false,
                _ => {}
            }
        }
        let mut pending: HashSet<_> = self.operation_ids.iter().collect();
        if pending.is_empty() || pending.len() != self.operation_ids.len() {
            return false;
        }
        let Some(writers) = plan.model_writes(&self.module_id, &self.role.model_id) else {
            return false;
        };
        let mut save = self.save.as_ref();
        for (op, write) in writers {
            match write {
                ModelWrite::Delete(d)
                    if d.lock.as_ref().is_some_and(|l| relation.matches_lock(l)) => {}
                ModelWrite::CollectionDelete(s) => {
                    let Some(v) = save.take() else { return false };
                    if v.operation_id != op.id
                        || v.lock_id != s.lock.id
                        || !relation
                            .child
                            .fields
                            .iter()
                            .any(|f| f.id == v.member_field_id && f.name == s.member.field.field)
                    {
                        return false;
                    }
                }
                // 同一次保存的删、增共用一个根批准。两处映射已由计划重读核过。
                ModelWrite::CollectionInsert(_) => continue,
                _ => return false,
            }
            if !pending.remove(&op.id) {
                return false;
            }
        }
        pending.is_empty() && save.is_none()
    }
}

impl Verification {
    pub(super) fn check_collections(&self, plan: &ApiPlan, blockers: &mut Vec<&'static str>) {
        if !locks_match(plan, self.delete_locks.as_deref().unwrap_or_default()) {
            blockers.push(if self.delete_locks.is_none() {
                "deleteLockCoverageUnknown"
            } else {
                "deleteLockMismatch"
            });
        }
        let Some(version) = &self.collection_version else {
            if plan.operations.iter().any(|op| {
                matches!(
                    op.action,
                    Action::CollectionQuery(_) | Action::CollectionSave(_)
                )
            }) {
                blockers.push("collectionVersionCoverageUnknown");
            }
            return;
        };
        if !version.matches(plan) {
            blockers.push("collectionVersionMismatch");
        }
        if version.new_writes_protected != Some(true) {
            blockers.push("collectionWritesUnconfirmed");
        }
        if version.existing_scopes_validated != Some(true) {
            blockers.push("existingScopesUnconfirmed");
        }
        match version.differences.as_deref() {
            Some([]) => {}
            Some(_) => blockers.push("collectionVersionDifferences"),
            None => blockers.push("collectionVersionDifferencesUnknown"),
        }
    }
}
