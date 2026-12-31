//! 由授权方提供一次发布核对的只读资料。匹配只能证明输入相互一致。
use super::key_groups;
use nowui_ir::{ApiPlan, KeyGroup};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Evidence {
    target_digest: Option<String>,
    #[serde(default)]
    data_state: DataState,
    ledger: Option<Ledger>,
    verification: Option<Verification>,
}

#[derive(Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum DataState {
    #[default]
    Unknown,
    Empty,
    Present,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ledger {
    release_id: String,
    target_digest: String,
    build_id: String,
    structure_digest: String,
    migration_digest: String,
}

// 直接读取 nowui-server verify 生成的一次快照。它不包含迁移账本。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Verification {
    verification_id: String,
    build_id: String,
    target_digest: String,
    checked_at: String,
    snapshot: String,
    blocked_operations: Vec<String>,
    models: Vec<Protection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Protection {
    model_id: String,
    table: String,
    fields: BTreeMap<String, String>,
    unique: Option<Vec<Vec<String>>>,
    indexes: Option<Vec<Vec<String>>>,
    new_writes_protected: bool,
    existing_rows_validated: bool,
    differences: Vec<String>,
}

fn matches_groups(groups: &[KeyGroup], report: Option<&[Vec<String>]>, required: bool) -> bool {
    let Some(confirmed) = report else {
        // 只有模型未声明任何一类组合时，才可沿用原有的表列核对范围。
        return !required;
    };
    let mut actual: Vec<_> = confirmed.iter().collect();
    actual.sort_unstable();
    actual
        .into_iter()
        .map(|group| group.as_slice())
        .eq(key_groups(groups))
}

impl Verification {
    fn covers(&self, previous: &ApiPlan) -> bool {
        let mut pending: BTreeMap<_, _> = previous.models.iter().map(|m| (&m.id, m)).collect();
        for report in &self.models {
            let Some(model) = pending.remove(&report.model_id) else {
                return false;
            };
            let grouped = !model.unique.is_empty() || !model.indexes.is_empty();
            if model.table != report.table
                || model.fields.len() != report.fields.len()
                || !matches_groups(&model.unique, report.unique.as_deref(), grouped)
                || !matches_groups(&model.indexes, report.indexes.as_deref(), grouped)
                || model
                    .fields
                    .iter()
                    .any(|f| report.fields.get(&f.id) != Some(&f.column))
                || !report.new_writes_protected
                || !report.existing_rows_validated
                || !report.differences.is_empty()
            {
                return false;
            }
        }
        pending.is_empty() && !previous.models.is_empty() && self.blocked_operations.is_empty()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Basis<'a> {
    data_state: &'a DataState,
    target_digest: Option<&'a str>,
    ledger: Option<&'a Ledger>,
    verification_id: Option<&'a str>,
    checked_at: Option<&'a str>,
    snapshot: Option<&'a str>,
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Evidence {
    pub(super) fn check<'a>(
        &'a self,
        previous: &ApiPlan,
        structure_digest: &str,
        blockers: &mut Vec<&'static str>,
    ) -> Basis<'a> {
        let target = self.target_digest.as_deref();
        if !target.is_some_and(is_digest) {
            blockers.push("targetUnknown");
        }
        if self.data_state == DataState::Unknown {
            blockers.push("dataStateUnknown");
        }
        match &self.ledger {
            None if self.data_state == DataState::Present => {
                blockers.push("existingDataWithoutLedger")
            }
            None => blockers.push("missingLedger"),
            Some(ledger) => {
                if ledger.release_id.trim().is_empty()
                    || Some(ledger.target_digest.as_str()) != target
                    || ledger.build_id != previous.build_id
                    || ledger.structure_digest != structure_digest
                    || !is_digest(&ledger.migration_digest)
                {
                    blockers.push("ledgerMismatch");
                }
            }
        }
        let report = self.verification.as_ref();
        match report {
            None => blockers.push("missingVerification"),
            Some(v) => {
                if v.verification_id.trim().is_empty()
                    || v.checked_at.trim().is_empty()
                    || v.snapshot.trim().is_empty()
                    || v.build_id != previous.build_id
                    || Some(v.target_digest.as_str()) != target
                {
                    blockers.push("verificationMismatch");
                }
                if !v.covers(previous) {
                    blockers.push("protectionUnconfirmed");
                }
            }
        }
        Basis {
            data_state: &self.data_state,
            target_digest: target,
            ledger: self.ledger.as_ref(),
            verification_id: report.map(|r| r.verification_id.as_str()),
            checked_at: report.map(|r| r.checked_at.as_str()),
            snapshot: report.map(|r| r.snapshot.as_str()),
        }
    }
}
