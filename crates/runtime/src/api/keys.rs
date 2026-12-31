//! 持久字段按本模型的永久身份解析。外层为集合，组内保留声明或实际键序。
use super::{Error, Result, primary_key};
use nowui_ir::{Field, FieldKind, KeyGroup, Model, quote_identifier as quote};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};

type Groups = BTreeSet<Vec<String>>;

fn members<'a>(table: &'a Model, group: &KeyGroup) -> Result<Vec<&'a Field>> {
    // PostgreSQL 标准构建每个索引至多 32 个键。
    if !(1..=32).contains(&group.fields.len()) {
        return Err(Error::Plan);
    }
    let mut fields = Vec::new();
    let mut seen = HashSet::new();
    for member in &group.fields {
        let field = table
            .fields
            .iter()
            .find(|field| field.id == member.field_id)
            .ok_or(Error::Plan)?;
        if field.nullable || field.kind == FieldKind::Version || !seen.insert(&field.id) {
            return Err(Error::Plan);
        }
        fields.push(field);
    }
    Ok(fields)
}

pub(super) fn columns(table: &Model, group: &KeyGroup) -> Result<String> {
    Ok(members(table, group)?
        .iter()
        .map(|field| quote(&field.column))
        .collect::<Vec<_>>()
        .join(", "))
}

pub(super) fn validate(table: &Model) -> Result<()> {
    // 主键和唯一约束已建立同序索引。反序和部分列仍是独立的访问路径。
    let mut seen = HashSet::from([vec![&primary_key(table)?.id]]);
    for group in table.unique.iter().chain(&table.indexes) {
        let ids = members(table, group)?
            .into_iter()
            .map(|field| &field.id)
            .collect();
        if !seen.insert(ids) {
            return Err(Error::Plan);
        }
    }
    Ok(())
}

#[derive(Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Keys {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unique: Option<Groups>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indexes: Option<Groups>,
}

fn declared(groups: &[KeyGroup]) -> Groups {
    groups
        .iter()
        .map(|group| group.fields.iter().map(|f| f.field_id.clone()).collect())
        .collect()
}

impl Keys {
    pub fn declared(table: &Model) -> Self {
        Self {
            unique: Some(declared(&table.unique)),
            indexes: Some(declared(&table.indexes)),
        }
    }

    // 只把目录中的实际键列映射回部署时的字段。表或列被重建时不能按同名补认身份。
    pub fn observed(table: &Model, deployed: &Value, actual: &Value) -> Self {
        if deployed["oid"].is_null()
            || actual["oid"] != deployed["oid"]
            || actual["kind"] != "r"
            || actual["partition"] != false
        {
            return Self::default();
        }
        let groups = |key: &str| -> Option<Groups> {
            let mut found = Groups::new();
            'group: for group in actual[key].as_array()? {
                let mut ids = Vec::new();
                for name in group.as_array()? {
                    let column = name.as_str()?;
                    let field = table.fields.iter().find(|f| f.column == column)?;
                    if field.nullable || field.kind == FieldKind::Version {
                        continue 'group;
                    }
                    let before = &deployed["columns"][column];
                    let after = &actual["columns"][column];
                    if before["position"].is_null()
                        || before["position"] != after["position"]
                        || before["type"] != after["type"]
                        || before["collation"] != after["collation"]
                    {
                        return None;
                    }
                    ids.push(field.id.clone());
                }
                if ids.is_empty() {
                    return None;
                }
                found.insert(ids);
            }
            Some(found)
        };
        Self {
            unique: groups("uniqueKeys"),
            indexes: groups("indexKeys"),
        }
    }
}
