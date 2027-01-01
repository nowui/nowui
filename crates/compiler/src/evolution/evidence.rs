//! 由授权方提供一次发布核对的只读资料。匹配只能证明输入相互一致。
mod collection;

use super::{PartialUnique, key_groups, partial_unique};
use nowui_ir::{ApiPlan, KeyGroup, Model};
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

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DataState {
    #[default]
    Unknown,
    Empty,
    Present,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ledger {
    pub release_id: String,
    pub target_digest: String,
    pub build_id: String,
    pub structure_digest: String,
    pub migration_digest: String,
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
    delete_locks: Option<Vec<collection::DeleteApproval>>,
    collection_version: Option<collection::Version>,
    models: Vec<Protection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Protection {
    model_id: String,
    table: String,
    #[serde(deserialize_with = "field_columns")]
    fields: BTreeMap<String, String>,
    unique: Option<Vec<Vec<String>>>,
    partial_unique: Option<Vec<PartialUnique>>,
    indexes: Option<Vec<Vec<String>>>,
    #[serde(default)]
    index_differences: Vec<String>,
    new_writes_protected: bool,
    existing_rows_validated: bool,
    differences: Vec<String>,
}

// 默认的映射解析会用最后一项覆盖前面的同名项，导致核验结论依赖报告顺序。
fn field_columns<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    struct Columns;

    impl<'de> serde::de::Visitor<'de> for Columns {
        type Value = BTreeMap<String, String>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("从字段永久身份到物理列名的唯一映射")
        }

        fn visit_map<M: serde::de::MapAccess<'de>>(
            self,
            mut map: M,
        ) -> Result<Self::Value, M::Error> {
            let mut columns = BTreeMap::new();
            while let Some((id, column)) = map.next_entry()? {
                if columns.insert(id, column).is_some() {
                    return Err(serde::de::Error::custom(
                        "核验报告的 fields 中有重复字段身份",
                    ));
                }
            }
            Ok(columns)
        }
    }

    deserializer.deserialize_map(Columns)
}

fn matches_groups(groups: &[KeyGroup], confirmed: &[Vec<String>]) -> bool {
    let mut actual: Vec<_> = confirmed.iter().map(Vec::as_slice).collect();
    actual.sort_unstable();
    actual.into_iter().eq(key_groups(groups))
}

fn matches_partial(model: &Model, confirmed: &[PartialUnique]) -> bool {
    let expected = partial_unique(model);
    let mut actual: Vec<_> = confirmed.iter().collect();
    actual.sort_unstable();
    actual.into_iter().eq(&expected)
}

fn known_index_fields(model: &Model, keys: &[Vec<String>]) -> bool {
    for key in keys {
        if key.is_empty() {
            return false;
        }
        for id in key {
            if !model.fields.iter().any(|field| &field.id == id) {
                return false;
            }
        }
    }
    true
}

impl Verification {
    fn check_models(
        &self,
        previous: &ApiPlan,
        blockers: &mut Vec<&'static str>,
    ) -> BTreeMap<&str, Vec<&str>> {
        let mut pending: BTreeMap<_, _> = previous.models.iter().map(|m| (&m.id, m)).collect();
        let mut differences: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        let mut protected = !pending.is_empty() && self.blocked_operations.is_empty();
        let mut partial_unknown = false;
        let mut index_unknown = false;
        let mut index_review = false;
        for report in &self.models {
            if !report.index_differences.is_empty() {
                differences
                    .entry(&report.model_id)
                    .or_default()
                    .extend(report.index_differences.iter().map(String::as_str));
            }
            let Some(model) = pending.remove(&report.model_id) else {
                protected = false;
                continue;
            };
            // 无组合声明的模型沿用原有表列核对范围。声明任一类后，两类都需要核查。
            let grouped = !model.unique.is_empty() || !model.indexes.is_empty();
            let unique = match &report.unique {
                Some(keys) => matches_groups(&model.unique, keys),
                None => !grouped,
            };
            match &report.partial_unique {
                Some(keys) if !matches_partial(model, keys) => protected = false,
                None if model.unique.iter().any(|g| g.predicate.is_some()) => {
                    partial_unknown = true
                }
                _ => {}
            }
            if model.table != report.table
                || model.fields.len() != report.fields.len()
                || model
                    .fields
                    .iter()
                    .any(|f| report.fields.get(&f.id) != Some(&f.column))
                || !unique
                || !report.new_writes_protected
                || !report.existing_rows_validated
                || !report.differences.is_empty()
            {
                protected = false;
            }
            // 普通索引只影响访问成本。没有记录与查过但未匹配，分别交给执行器复核。
            match &report.indexes {
                None if grouped => index_unknown = true,
                Some(keys) if !known_index_fields(model, keys) => index_unknown = true,
                Some(keys) if !matches_groups(&model.indexes, keys) => index_review = true,
                _ => {}
            }
        }
        if pending
            .values()
            .any(|m| m.unique.iter().any(|g| g.predicate.is_some()))
        {
            partial_unknown = true;
        }
        if !protected || partial_unknown || !pending.is_empty() {
            blockers.push("protectionUnconfirmed");
        }
        if partial_unknown {
            blockers.push("partialUniqueCoverageUnknown");
        }
        if index_unknown
            || pending
                .values()
                .any(|m| !m.unique.is_empty() || !m.indexes.is_empty())
        {
            blockers.push("indexCoverageUnknown");
        }
        if index_review || !differences.is_empty() {
            blockers.push("indexCostReviewRequired");
        }
        differences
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
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    index_differences: BTreeMap<&'a str, Vec<&'a str>>,
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Evidence {
    /// 核对资料中的预期目标，实际连接的库和模式仍须独立确认。
    pub fn target_digest(&self) -> Option<&str> {
        self.target_digest.as_deref()
    }

    pub fn ledger(&self) -> Option<&Ledger> {
        self.ledger.as_ref()
    }

    pub fn data_state(&self) -> DataState {
        self.data_state
    }

    pub fn verification_id(&self) -> Option<&str> {
        self.verification
            .as_ref()
            .map(|v| v.verification_id.as_str())
    }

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
        let index_differences = match report {
            None => {
                blockers.push("missingVerification");
                BTreeMap::new()
            }
            Some(v) => {
                if v.verification_id.trim().is_empty()
                    || v.checked_at.trim().is_empty()
                    || v.snapshot.trim().is_empty()
                    || v.build_id != previous.build_id
                    || Some(v.target_digest.as_str()) != target
                {
                    blockers.push("verificationMismatch");
                }
                v.check_collections(previous, blockers);
                v.check_models(previous, blockers)
            }
        };
        Basis {
            data_state: &self.data_state,
            target_digest: target,
            ledger: self.ledger.as_ref(),
            verification_id: report.map(|r| r.verification_id.as_str()),
            checked_at: report.map(|r| r.checked_at.as_str()),
            snapshot: report.map(|r| r.snapshot.as_str()),
            index_differences,
        }
    }
}

#[test]
fn verification_requires_one_column_per_field_identity() {
    fn parse(fields: &str) -> Result<Protection, serde_json::Error> {
        serde_json::from_str(&format!(
            r#"{{"modelId":"m","table":"t","fields":{{{fields}}},
              "newWritesProtected":true,"existingRowsValidated":true,"differences":[]}}"#
        ))
    }

    assert_eq!(parse(r#""a":"x","b":"y""#).unwrap().fields.len(), 2);
    for fields in [
        r#""a":"x","a":"y""#,
        r#""a":"y","a":"x""#,
        r#""a":"x","\u0061":"x""#,
    ] {
        assert!(parse(fields).is_err());
    }
}
