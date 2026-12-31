//! 持久字段按本模型的永久身份解析。外层为集合，组内保留声明或实际键序。
use super::{Error, Result, primary_key};
use nowui_ir::{Field, FieldKind, KeyGroup, KeyPredicate, Model, quote_identifier as quote};
use serde::Serialize;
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

pub(super) fn null_field<'a>(table: &'a Model, group: &KeyGroup) -> Result<Option<&'a Field>> {
    let Some(KeyPredicate::IsNull { field_id, .. }) = &group.predicate else {
        return Ok(None);
    };
    let column = table
        .fields
        .iter()
        .find(|f| &f.id == field_id && f.nullable && f.kind != FieldKind::Version)
        .ok_or(Error::Plan)?;
    Ok(Some(column))
}

pub(super) fn validate(table: &Model) -> Result<()> {
    if table.indexes.iter().any(|group| group.predicate.is_some()) {
        return Err(Error::Plan);
    }
    // 部分索引只覆盖满足谓词的行，不能替代同序的全表索引。
    let mut seen = HashSet::from([(vec![&primary_key(table)?.id], None)]);
    for group in table.unique.iter().chain(&table.indexes) {
        let ids = members(table, group)?
            .into_iter()
            .map(|field| &field.id)
            .collect();
        let condition = null_field(table, group)?.map(|f| &f.id);
        if !seen.insert((ids, condition)) {
            return Err(Error::Plan);
        }
    }
    Ok(())
}

#[derive(Clone, Serialize, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct PartialUnique {
    fields: Vec<String>,
    predicate: Predicate,
}

#[derive(Clone, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Predicate {
    IsNull { field_id: String },
}

impl PartialUnique {
    pub fn is_null(fields: Vec<String>, field_id: String) -> Self {
        Self {
            fields,
            predicate: Predicate::IsNull { field_id },
        }
    }
}

#[derive(Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Keys {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unique: Option<Groups>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indexes: Option<Groups>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_unique: Option<BTreeSet<PartialUnique>>,
}

fn ids(group: &KeyGroup) -> Vec<String> {
    group
        .fields
        .iter()
        .map(|member| member.field_id.clone())
        .collect()
}

impl Keys {
    pub fn declared(table: &Model) -> Self {
        let mut unique = Groups::new();
        let mut partial = BTreeSet::new();
        for group in &table.unique {
            match &group.predicate {
                None => {
                    unique.insert(ids(group));
                }
                Some(KeyPredicate::IsNull { field_id, .. }) => {
                    partial.insert(PartialUnique::is_null(ids(group), field_id.clone()));
                }
            }
        }
        Self {
            unique: Some(unique),
            indexes: Some(table.indexes.iter().map(ids).collect()),
            partial_unique: Some(partial),
        }
    }
}
