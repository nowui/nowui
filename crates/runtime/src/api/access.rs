use std::collections::{BTreeMap, BTreeSet};

use nowui_ir::{Field, Model, Relation};
use serde::Deserialize;
use uuid::Uuid;

use super::{Error, Result};

pub(super) const MAX_KEYS: usize = 4096;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CollectionGrant {
    foreign_key_id: String,
    #[serde(deserialize_with = "parent_keys")]
    parent_keys: BTreeSet<Uuid>,
}

fn collection<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<CollectionGrant>, D::Error> {
    CollectionGrant::deserialize(d).map(Some)
}

fn parent_keys<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<BTreeSet<Uuid>, D::Error> {
    let keys = parse_keys(&Vec::<String>::deserialize(d)?)?;
    if keys.len() > MAX_KEYS {
        return Err(serde::de::Error::custom("集合授权父键过多"));
    }
    Ok(keys)
}

fn parse_keys<E: serde::de::Error>(keys: &[String]) -> std::result::Result<BTreeSet<Uuid>, E> {
    keys.iter()
        .map(|s| super::input::key(s).map_err(|_| E::custom("授权主键不符合 UUID 规范")))
        .collect()
}

/// 一条完整的操作授权。只读取受限配置，不能从请求中传入。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub operation_id: String,
    #[serde(skip)]
    pub(super) cursor: super::cursor::CursorKey,
    #[serde(deserialize_with = "row_keys")]
    rows: BTreeMap<String, BTreeSet<Uuid>>,
    #[serde(default, deserialize_with = "collection")]
    collection: Option<CollectionGrant>,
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
) -> std::result::Result<BTreeMap<String, BTreeSet<Uuid>>, D::Error> {
    let rows = BTreeMap::<String, Vec<String>>::deserialize(d)?;
    rows.into_iter()
        .map(|(name, keys)| Ok((name, parse_keys(&keys)?)))
        .collect()
}

impl Grant {
    #[cfg(feature = "security-openssl")]
    pub(super) fn for_page(mut self, table: &Model, rows: BTreeSet<Uuid>) -> Self {
        self.rows = BTreeMap::from([(table.name.clone(), rows)]);
        self
    }

    pub(super) fn keys(&self, model: &Model) -> Result<&BTreeSet<Uuid>> {
        let keys = self.rows.get(&model.name).ok_or(Error::Forbidden)?;
        if keys.len() > MAX_KEYS {
            return Err(Error::Limit);
        }
        Ok(keys)
    }

    // 完整成员资格必须由同一份授权明确给出，不能从一批子行主键推导。
    pub(super) fn allow_collection(
        &self,
        relation: Relation<'_>,
        member: &Field,
        parent_id: Uuid,
    ) -> Result<()> {
        let scope = self.collection.as_ref().ok_or(Error::Forbidden)?;
        let Relation {
            child,
            foreign,
            parent,
            key,
        } = relation;
        if scope.foreign_key_id != foreign.id
            || !scope.parent_keys.contains(&parent_id)
            || !self.keys(parent)?.contains(&parent_id)
            || self.rows.contains_key(&child.name)
            || !self.create.contains(&child.name)
            || !self.delete.contains(&child.name)
        {
            return Err(Error::Forbidden);
        }
        allow(&self.read, parent, key)?;
        allow(&self.read, child, member)?;
        for fields in [&self.filter, &self.join] {
            allow(fields, parent, key)?;
            allow(fields, child, foreign)?;
        }
        allow(&self.order, child, member)?;
        allow(&self.write, child, foreign)?;
        allow(&self.write, child, member)
    }
}

pub(super) fn allow(fields: &BTreeSet<String>, model: &Model, field: &Field) -> Result<()> {
    if fields.contains(&format!("{}.{}", model.name, field.name)) {
        Ok(())
    } else {
        Err(Error::Forbidden)
    }
}
