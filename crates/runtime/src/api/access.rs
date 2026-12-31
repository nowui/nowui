use std::collections::{BTreeMap, BTreeSet};

use nowui_ir::{Field, Model};
use serde::Deserialize;

use super::{Error, Result};

/// 一条完整的操作授权。只读取受限配置，不能从请求中传入。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub operation_id: String,
    #[serde(skip)]
    pub(super) cursor: super::cursor::CursorKey,
    #[serde(deserialize_with = "row_keys")]
    rows: BTreeMap<String, BTreeSet<uuid::Uuid>>,
    #[serde(default)]
    pub read: BTreeSet<String>,
    #[serde(default)]
    pub filter: BTreeSet<String>,
    #[serde(default)]
    pub order: BTreeSet<String>,
    #[serde(default)]
    pub join: BTreeSet<String>,
    #[serde(default)]
    pub write: BTreeSet<String>,
    #[serde(default)]
    pub aggregate: BTreeSet<String>,
    #[serde(default)]
    pub create: BTreeSet<String>,
    #[serde(default)]
    pub delete: BTreeSet<String>,
}

fn row_keys<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<BTreeMap<String, BTreeSet<uuid::Uuid>>, D::Error> {
    let rows = BTreeMap::<String, Vec<String>>::deserialize(d)?;
    rows.into_iter()
        .map(|(name, keys)| {
            let ids = keys
                .iter()
                .map(|s| {
                    super::input::key(s)
                        .map_err(|_| serde::de::Error::custom("授权主键不符合 UUID 规范"))
                })
                .collect::<std::result::Result<_, D::Error>>()?;
            Ok((name, ids))
        })
        .collect()
}

impl Grant {
    pub(super) fn keys(&self, model: &Model) -> Result<&BTreeSet<uuid::Uuid>> {
        let keys = self.rows.get(&model.name).ok_or(Error::Forbidden)?;
        if keys.len() > 4096 {
            return Err(Error::Limit);
        }
        Ok(keys)
    }
}

pub(super) fn allow(fields: &BTreeSet<String>, model: &Model, field: &Field) -> Result<()> {
    if fields.contains(&format!("{}.{}", model.name, field.name)) {
        Ok(())
    } else {
        Err(Error::Forbidden)
    }
}
