//! 只接受与同版编译器重算结果逐字一致、且已独立批准的迁移原件。
use nowui_compiler::evolution::{self, DataState, Evidence, Ledger};
use nowui_ir::{Action, ApiPlan, FieldKind, KeyPredicate};
use nowui_runtime::api::ReceiptHistory;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::index::{IndexBinding, IndexStep};
use crate::{Error, Result};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Approval {
    release_id: String,
    target_digest: String,
    migration_digest: String,
    evidence_digest: Option<String>,
    copy: Option<TextCopy>,
    switch: Option<TextCopy>,
    index: Option<IndexBinding>,
    index_oid: Option<String>,
    #[serde(default, deserialize_with = "history")]
    receipt_history: Option<ReceiptHistory>,
}

/// 仅按批准的永久身份逐行原样复制，不从字段类型推断用途。
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextCopy {
    pub application_id: String,
    pub module_id: String,
    pub model_id: String,
    pub source_field_id: String,
    pub target_field_id: String,
    pub batch_size: i32,
}

fn history<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<ReceiptHistory>, D::Error> {
    ReceiptHistory::deserialize(d).map(Some)
}

fn receipt_root(plan: &ApiPlan) -> Result<Option<&nowui_ir::Operation>> {
    ReceiptHistory::root(plan).map_err(|_| Error("回执只支持单个无返回直接更新或父子创建根"))
}

pub struct Release {
    pub receipt_history: Option<ReceiptHistory>,
    pub ledger: Ledger,
    pub original: Vec<u8>,
    pub step: Step,
}

pub enum Step {
    Baseline,
    Upgrade {
        evidence: Box<Evidence>,
        next: Box<ApiPlan>,
        change: Change,
    },
}

pub enum Change {
    Operation,
    Rename(Rename),
    Extend(TextCopy),
    Switch(TextCopy),
    Index(Box<IndexStep>),
}

pub struct Rename {
    pub table: String,
    pub from: String,
    pub to: String,
}

fn sha256(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(hex, "{byte:02x}").expect("writing to a String");
    }
    hex
}

impl Approval {
    fn check(&self, original: &[u8], evidence: Option<&[u8]>) -> Result<()> {
        if self.release_id.trim().is_empty()
            || self.release_id.len() > 128
            || self.release_id.chars().any(char::is_control)
            || self.target_digest.len() != 64
            || !self.target_digest.bytes().all(|b| b.is_ascii_hexdigit())
            || sha256(original) != self.migration_digest
            || evidence.map(sha256) != self.evidence_digest
        {
            return Err(Error("发布身份、目标或原件摘要与批准不符"));
        }
        Ok(())
    }

    fn ledger(&self, plan: &ApiPlan, digest: &str) -> Ledger {
        Ledger {
            release_id: self.release_id.clone(),
            target_digest: self.target_digest.clone(),
            migration_digest: self.migration_digest.clone(),
            build_id: plan.build_id.clone(),
            structure_digest: digest.to_owned(),
        }
    }

    pub fn baseline(self, plan: &ApiPlan, original: Vec<u8>) -> Result<Release> {
        self.check(&original, None)?;
        if receipt_root(plan)?.is_some() != self.receipt_history.is_some()
            || self
                .receipt_history
                .as_ref()
                .is_some_and(|h| !h.approved_for(plan, true))
        {
            return Err(Error("基线须独立批准本次安装及空回执历史"));
        }
        if self.copy.is_some()
            || self.switch.is_some()
            || self.index.is_some()
            || self.index_oid.is_some()
        {
            return Err(Error("建立初始账本时不能夹带迁移步骤"));
        }
        // 首次发布只取同一声明的结构摘要。空库与无账本需在目标事务内证明。
        let empty = Evidence::default();
        let report =
            evolution::compare(plan, plan, &empty).map_err(|_| Error("不能核对初始结构"))?;
        Ok(Release {
            ledger: self.ledger(plan, report.migration.target_structure_digest()),
            original,
            receipt_history: self.receipt_history,
            step: Step::Baseline,
        })
    }

    pub fn upgrade(
        mut self,
        old: &ApiPlan,
        next: ApiPlan,
        raw: &[u8],
        original: Vec<u8>,
    ) -> Result<Release> {
        self.check(&original, Some(raw))?;
        evolution::check_migration_assembly(old, &next)
            .map_err(|_| Error("迁移前后的应用装配不一致"))?;
        let evidence: Evidence = serde_json::from_slice(raw).map_err(|_| Error("核对资料无效"))?;
        let report =
            evolution::compare(old, &next, &evidence).map_err(|_| Error("不能核对两版结构"))?;
        if serde_json::to_vec(&report).map_err(|_| Error("无法复算迁移原件"))? != original {
            return Err(Error("迁移原件与两版计划及核对资料不符"));
        }
        let migration = &report.migration;
        if !migration.blockers().is_empty()
            || evidence.target_digest() != Some(&self.target_digest)
            || evidence.verification_id().is_none()
            || evidence.data_state() == DataState::Unknown
            || evidence
                .ledger()
                .is_none_or(|l| l.release_id == self.release_id)
        {
            return Err(Error("核对资料不足、发布身份重复或存在迁移阻断项"));
        }
        let change = match (
            self.copy.take(),
            self.switch.take(),
            self.index.take(),
            self.index_oid.take(),
        ) {
            (None, None, Some(index), oid) => {
                let proof = self
                    .evidence_digest
                    .take()
                    .ok_or(Error("缺少核对资料摘要"))?;
                let step =
                    index.approve(old, &next, &report, &self.migration_digest, proof, oid)?;
                Change::Index(Box::new(step))
            }
            (None, Some(binding), None, None) => text_switch(old, &next, &report, binding)?,
            (copy, None, None, None) => permitted_change(old, &next, &report, copy)?,
            _ => return Err(Error("扩列、读写切换和普通索引须分别批准")),
        };
        match (
            receipt_root(old)?,
            receipt_root(&next)?,
            &self.receipt_history,
        ) {
            (None, None, None) => {}
            (Some(a), Some(b), Some(h))
                if matches!(change, Change::Operation)
                    && h.approved_for(old, false)
                    && h.approved_for(&next, false)
                    && a.module_id == b.module_id
                    && a.id == b.id
                    && a.name == b.name
                    && !report
                        .changes
                        .iter()
                        .any(|c| c.id == a.id || c.operation_ids.contains(&a.id)) =>
            {
                match (&a.action, &b.action) {
                    (Action::Create(_), Action::Create(_)) => {
                        evolution::check_create_receipt_contract(
                            old,
                            &next,
                            &old.assembly.application.id,
                            &a.id,
                        )
                        .map_err(|_| Error("创建合同或其依赖已改变"))?;
                    }
                    (Action::Command(_), Action::Command(_)) => (),
                    _ => return Err(Error("不能改变回执的命令类型")),
                }
            }
            _ => return Err(Error("回执范围、历史批准或本次操作变更不符")),
        }
        Ok(Release {
            ledger: self.ledger(&next, migration.target_structure_digest()),
            original,
            receipt_history: self.receipt_history,
            step: Step::Upgrade {
                evidence: Box::new(evidence),
                next: Box::new(next),
                change,
            },
        })
    }
}

fn text_switch(
    old: &ApiPlan,
    next: &ApiPlan,
    report: &evolution::Evolution<'_>,
    binding: TextCopy,
) -> Result<Change> {
    let migration = &report.migration;
    if !migration.proposals().is_empty()
        || migration.previous_structure_digest() != migration.target_structure_digest()
        || !(1..=100).contains(&binding.batch_size)
    {
        return Err(Error("切换须保持已扩列的结构并沿用原回填范围"));
    }
    evolution::check_text_switch(
        old,
        next,
        &binding.application_id,
        &binding.module_id,
        &binding.model_id,
        &binding.source_field_id,
        &binding.target_field_id,
    )
    .map_err(|_| Error("切换须只改变已批准的一处读取和一处更新的列来源"))?;
    Ok(Change::Switch(binding))
}

// 同一列改名保持原物理身份。禁止把其他操作变更或约束调整夹带在一次改名中。
fn permitted_change(
    old: &ApiPlan,
    next: &ApiPlan,
    report: &evolution::Evolution<'_>,
    copy: Option<TextCopy>,
) -> Result<Change> {
    let unsupported = || Error("仅处理同一装配的纯操作变更、单列改名或已核准的文本扩列");
    let migration = &report.migration;
    if let Some(copy) = copy {
        let [p] = migration.proposals() else {
            return Err(unsupported());
        };
        let [c] = report.changes.as_slice() else {
            return Err(unsupported());
        };
        if p.change_index != 0
            || p.kind != "newInTarget"
            || p.requires_rule
            || c.entity != "field"
            || c.id != copy.target_field_id
            || c.aspect != "presence"
            || !c.before.is_null()
            || !c.operation_ids.is_empty()
            || !(1..=100).contains(&copy.batch_size)
        {
            return Err(Error("复制需要单独新增的未使用文本列，每批 1 至 100 行"));
        }
        let extension = evolution::check_text_extension(
            old,
            next,
            &copy.application_id,
            &copy.module_id,
            &copy.model_id,
            &copy.source_field_id,
            &copy.target_field_id,
        )
        .map_err(|_| Error("批准的来源或目标与扩列声明不一致"))?;
        let location = p.after.as_ref().ok_or_else(unsupported)?;
        if p.before.is_some()
            || location.table != extension.model.table
            || location.column.as_ref() != Some(&extension.target.column)
        {
            return Err(Error("新增提议和目标列的物理位置不符"));
        }
        return Ok(Change::Extend(copy));
    }
    match migration.proposals() {
        [] if migration.previous_structure_digest() == migration.target_structure_digest()
            && !report.changes.is_empty()
            && report
                .changes
                .iter()
                .all(|c| c.entity == "operation" && c.aspect != "presence") =>
        {
            Ok(Change::Operation)
        }
        [p] if p.kind == "rename" && !p.requires_rule => {
            let change = report.changes.get(p.change_index).ok_or_else(unsupported)?;
            if change.entity != "field"
                || change.aspect != "column"
                || report.changes.iter().any(|c| {
                    c.entity != "field"
                        || c.id != change.id
                        || !matches!(c.aspect, "column" | "name")
                })
            {
                return Err(unsupported());
            }
            let before = p.before.as_ref().ok_or_else(unsupported)?;
            let after = p.after.as_ref().ok_or_else(unsupported)?;
            let column = |plan: &ApiPlan, location: &evolution::Location| {
                let m = plan.models.iter().find(|m| m.table == location.table)?;
                let field = m.fields.iter().find(|f| f.id == change.id)?;
                let indexed = m.indexes.iter().chain(&m.unique).any(|g| {
                    g.fields.iter().any(|f| f.field_id == field.id)
                        || matches!(&g.predicate, Some(KeyPredicate::IsNull { field_id, .. }) if field_id == &field.id)
                });
                (field.kind == FieldKind::Text
                    && !indexed
                    && location.column.as_ref() == Some(&field.column))
                .then(|| (m.id.clone(), field.column.clone()))
            };
            let (id, from) = column(old, before).ok_or_else(unsupported)?;
            let (new_id, to) = column(next, after).ok_or_else(unsupported)?;
            if id != new_id || before.table != after.table || from == to {
                return Err(unsupported());
            }
            Ok(Change::Rename(Rename {
                table: before.table.clone(),
                from,
                to,
            }))
        }
        _ => Err(unsupported()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_may_be_absent_but_must_not_be_null() {
        let mut v = serde_json::json!({"releaseId":"r","targetDigest":"a".repeat(64),"migrationDigest":"b".repeat(64)});
        assert!(serde_json::from_value::<Approval>(v.clone()).is_ok());
        v["receiptHistory"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<Approval>(v).is_err());
    }

    #[test]
    fn approval_binds_original_bytes_and_separate_evidence() {
        let original = b"{}";
        let evidence = b"null";
        let mut approval = Approval {
            release_id: "release".into(),
            target_digest: "a".repeat(64),
            migration_digest: sha256(original),
            evidence_digest: None,
            copy: None,
            switch: None,
            index: None,
            index_oid: None,
            receipt_history: None,
        };
        assert!(approval.check(original, None).is_ok());
        assert!(approval.check(original, Some(evidence)).is_err());
        assert!(approval.check(b"{}\n", None).is_err());
        approval.evidence_digest = Some(sha256(evidence));
        assert!(approval.check(original, Some(evidence)).is_ok());
        assert!(approval.check(original, Some(original)).is_err());
        assert!(approval.check(original, None).is_err());
        approval.release_id.clear();
        assert!(approval.check(original, Some(evidence)).is_err());
    }
}
