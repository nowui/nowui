//! 每次关联存在判断有独立的子项范围。同一授权内只复用可见主键的绑定。
use std::collections::{BTreeMap, btree_map::Entry};

use nowui_ir::{
    Comparison, Condition, FieldKind, FieldRef, MAX_SAFE_INTEGER, Model, PredicateValue,
    quote_identifier as quote,
};
use tokio_postgres::types::Type;

use super::{Error, Grant, Result, access::allow, db::Bindings, primary_key, read::direct};

pub(super) struct ChildScope {
    pub source: String,
    pub key: String,
}

impl ChildScope {
    pub fn exists(&self, parent_key: &str) -> String {
        format!(
            "EXISTS (SELECT 1 {} AND {} = {parent_key})",
            self.source, self.key
        )
    }
}

pub(super) struct ChildFilters<'a> {
    grant: &'a Grant,
    args: &'a mut Bindings,
    visible: BTreeMap<String, String>,
    indexes: &'a mut Vec<usize>,
    next_index: usize,
}

impl<'a> ChildFilters<'a> {
    pub fn new(
        grant: &'a Grant,
        args: &'a mut Bindings,
        indexes: &'a mut Vec<usize>,
        first_index: usize,
    ) -> Self {
        Self {
            grant,
            args,
            visible: BTreeMap::new(),
            indexes,
            next_index: first_index,
        }
    }

    pub fn scope(
        &mut self,
        parent: &Model,
        child: &Model,
        foreign_key: &FieldRef,
        conditions: &[Condition],
    ) -> Result<ChildScope> {
        let fk = direct(child, foreign_key, &self.grant.join)?;
        if fk.kind != FieldKind::Reference
            || fk.nullable
            || fk.references.as_ref() != Some(&parent.name)
            || conditions.is_empty()
        {
            return Err(Error::Plan);
        }
        allow(&self.grant.join, parent, primary_key(parent)?)?;
        let ids = match self.visible.entry(child.name.clone()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let keys: Vec<_> = self.grant.keys(child)?.iter().copied().collect();
                entry.insert(self.args.push_array(keys, Type::UUID_ARRAY))
            }
        };
        let pk = quote(&primary_key(child)?.column);
        let mut predicates = vec![format!("c.{pk} = ANY({ids})")];
        for term in conditions {
            let field = direct(child, &term.field, &self.grant.filter)?;
            if field.nullable {
                return Err(Error::Plan);
            }
            let value = match (field.kind, term.value) {
                (FieldKind::Boolean, PredicateValue::Boolean(v)) => self.args.push(v, Type::BOOL),
                (FieldKind::Integer, PredicateValue::Integer(v))
                    if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&v) =>
                {
                    self.args.push(v, Type::INT8)
                }
                _ => return Err(Error::Plan),
            };
            let op = match term.comparison {
                Comparison::Equal => "=",
                Comparison::GreaterThan if field.kind == FieldKind::Integer => ">",
                _ => return Err(Error::Plan),
            };
            predicates.push(format!("c.{} {op} {value}", quote(&field.column)));
            self.indexes.push(self.next_index);
            self.next_index += 1;
        }
        Ok(ChildScope {
            source: format!(
                "FROM {} c WHERE {}",
                quote(&child.table),
                predicates.join(" AND ")
            ),
            key: format!("c.{}", quote(&fk.column)),
        })
    }
}
