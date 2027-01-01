//! 先锁父行和权威集合版本，再按新快照读取原组。请求和原组分别限量、分别编号。
use std::collections::HashSet;

use nowui_ir::{CollectionSave, Field, Relation, quote_identifier as quote};
use serde_json::json;
use tokio_postgres::{Row, Transaction, types::Type};
use uuid::Uuid;

use super::{
    Admission, Api, Batch, Bindings, BoundSql, Change, Error, Grant, Result, Statement, Trace,
    Work, Write, allow, field, input,
};
use crate::api::collection::LOCK;

pub(super) struct Save<'a> {
    spec: &'a CollectionSave,
    scope: Relation<'a>,
    key: &'a Field,
    version: &'a Field,
    member: &'a Field,
    grant: &'a Grant,
    parent: Uuid,
    expected_version: i64,
    wanted: Vec<Uuid>,
}

struct Current {
    key: Uuid,
    version: i64,
    member: Uuid,
}

struct Difference {
    remove: Vec<Change>,
    add: Vec<(usize, Uuid)>,
}

impl Api {
    pub(in crate::api) fn prepare_collection<'a>(
        &'a self,
        spec: &'a CollectionSave,
        grant: &'a Grant,
        raw: &str,
        trace: &mut Trace,
    ) -> Result<Batch<'a>> {
        let scope = self
            .collection_version
            .as_ref()
            .ok_or(Error::Plan)?
            .role
            .relation(&self.plan)?;
        let key = field(scope.child, &spec.current_key.field.field)?;
        let version = field(scope.child, &spec.current_version.field.field)?;
        let member = field(scope.child, &spec.member.field.field)?;
        let input::Object(fields) = input::object(raw)?;
        if fields.len() != 4 {
            return Err(Error::Input);
        }
        let get = |name: &str| fields.get(name).copied().ok_or(Error::Input);
        let parent = input::key(&input::string(get(&spec.parent.input)?)?)?;
        let items = input::Items::parse(get(&spec.items.name)?)?;
        trace.input_count = Some(items.count);
        grant.allow_collection(scope, member, parent)?;
        for column in [key, version] {
            allow(&grant.read, scope.child, column)?;
            allow(&grant.filter, scope.child, column)?;
        }

        let expected_version = input::int64(&input::string(get(&spec.version_input.name)?)?)?;
        let clear: bool =
            serde_json::from_str(get(&spec.clear.name)?.get()).map_err(|_| Error::Input)?;
        let mut wanted = Vec::with_capacity(items.count.min(spec.max_items as usize));
        for raw in items.checked(0, spec.max_items)? {
            let input::Object(row) = input::object(raw)?;
            let target = row
                .get(&spec.target.name)
                .filter(|_| row.len() == 1)
                .ok_or(Error::Input)?;
            wanted.push(input::key(&input::string(target)?)?);
        }
        if expected_version < 1
            || clear != wanted.is_empty()
            || wanted.iter().collect::<HashSet<_>>().len() != wanted.len()
        {
            return Err(Error::Declared(spec.invalid.code.clone()));
        }
        let save = Save {
            spec,
            scope,
            key,
            version,
            member,
            grant,
            parent,
            expected_version,
            wanted,
        };
        Ok(Batch {
            work: Work::Collection(Box::new(save)),
            result: None,
        })
    }
}

impl Save<'_> {
    fn parent_lock(&self) -> BoundSql {
        let mut args = Bindings::default();
        let parent = args.push(self.parent, Type::UUID);
        let table = quote(&self.scope.parent.table);
        let key = quote(&self.scope.key.column);
        let sql = format!("SELECT {key} FROM {table} WHERE {key} = {parent} FOR UPDATE");
        let statement = Statement::read(
            "collectionParentLock",
            vec![self.scope.key.name.clone()],
            vec![0],
            &args,
        );
        BoundSql {
            sql,
            args,
            statement,
        }
    }

    fn version_lock(&self) -> BoundSql {
        let mut args = Bindings::default();
        let parent = args.push(self.parent, Type::UUID);
        let sql = format!("SELECT * FROM {LOCK}({parent})");
        let statement = Statement::read(
            "collectionVersionLock",
            vec![self.scope.foreign.name.clone()],
            vec![],
            &args,
        );
        BoundSql {
            sql,
            args,
            statement,
        }
    }

    fn current(&self) -> BoundSql {
        let mut args = Bindings::default();
        let parent = args.push(self.parent, Type::UUID);
        let limit = args.push(i64::from(self.spec.max_items) + 1, Type::INT8);
        let sql = format!(
            "SELECT {key}, {version}, {member} FROM {child}
             WHERE {source} = {parent} ORDER BY {member} ASC LIMIT {limit}",
            key = quote(&self.key.column),
            version = quote(&self.version.column),
            member = quote(&self.member.column),
            child = quote(&self.scope.child.table),
            source = quote(&self.scope.foreign.column),
        );
        let columns = vec![
            self.key.name.clone(),
            self.version.name.clone(),
            self.member.name.clone(),
        ];
        let statement = Statement::read("collectionCurrent", columns, vec![1], &args);
        BoundSql {
            sql,
            args,
            statement,
        }
    }

    fn changes(&self, current: Vec<Current>) -> Result<Vec<Write>> {
        let Difference { remove, add } = difference(current, &self.wanted, self.spec.max_items)?;
        if remove.is_empty() && add.is_empty() {
            return Err(Error::Declared(self.spec.unchanged.code.clone()));
        }
        // 保留项无须重新获准关联，所有新增目标须在发出首条变更前核完。
        if !add.is_empty() {
            allow(&self.grant.join, self.scope.child, self.member)?;
            let allowed = self.grant.keys(self.scope.parent)?;
            if add.iter().any(|(_, target)| !allowed.contains(target)) {
                return Err(Error::Forbidden);
            }
        }
        let mut writes = Vec::new();
        if !remove.is_empty() {
            writes.push(self.delete(remove));
        }
        if !add.is_empty() {
            writes.push(self.insert(add));
        }
        Ok(writes)
    }

    fn delete(&self, expected: Vec<Change>) -> Write {
        let mut args = Bindings::default();
        let keys = args.push_array(expected.iter().map(|c| c.key).collect(), Type::UUID_ARRAY);
        let versions = args.push_array(
            expected.iter().map(|c| c.version).collect(),
            Type::INT8_ARRAY,
        );
        let parent = args.push(self.parent, Type::UUID);
        let sql = format!(
            "DELETE FROM {child} AS t USING unnest({keys}, {versions}) AS s(k,v)
             WHERE t.{key}=s.k AND t.{version}=s.v AND t.{source}={parent}
             RETURNING t.{key}, t.{version}, json_build_array(t.{member})",
            key = quote(&self.key.column),
            version = quote(&self.version.column),
            child = quote(&self.scope.child.table),
            source = quote(&self.scope.foreign.column),
            member = quote(&self.member.column),
        );
        let columns = vec![
            self.key.name.clone(),
            self.version.name.clone(),
            self.scope.foreign.name.clone(),
        ];
        let mut statement = Statement::write("collectionDelete", columns, vec![], &args);
        statement.current_indexes = Some(expected.iter().map(|c| c.index).collect());
        Write {
            query: BoundSql {
                sql,
                args,
                statement,
            },
            expected,
        }
    }

    fn insert(&self, add: Vec<(usize, Uuid)>) -> Write {
        let expected: Vec<_> = add
            .iter()
            .map(|&(index, target)| Change {
                index,
                key: Uuid::new_v4(),
                version: 1,
                values: vec![json!(self.parent.to_string()), json!(target.to_string())],
            })
            .collect();
        let mut args = Bindings::default();
        let keys = args.push_array(expected.iter().map(|c| c.key).collect(), Type::UUID_ARRAY);
        let members = args.push_array(
            add.into_iter().map(|(_, id)| id).collect(),
            Type::UUID_ARRAY,
        );
        let parent = args.push(self.parent, Type::UUID);
        let sql = format!(
            "INSERT INTO {child} ({key}, {source}, {member})
             SELECT s.k, {parent}, s.m FROM unnest({keys}, {members}) AS s(k,m)
             RETURNING {key}, {version}, json_build_array({source}, {member})",
            key = quote(&self.key.column),
            version = quote(&self.version.column),
            child = quote(&self.scope.child.table),
            source = quote(&self.scope.foreign.column),
            member = quote(&self.member.column),
        );
        let columns = vec![self.scope.foreign.name.clone(), self.member.name.clone()];
        let indexes = expected.iter().map(|c| c.index).collect();
        let statement = Statement::write("collectionInsert", columns, indexes, &args);
        Write {
            query: BoundSql {
                sql,
                args,
                statement,
            },
            expected,
        }
    }

    pub(super) async fn apply(
        &self,
        tx: &Transaction<'_>,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<()> {
        let parent = read(tx, admission, trace, self.parent_lock()).await?;
        let stale = || Error::Declared(self.spec.stale.code.clone());
        match parent.as_slice() {
            [] => return Err(stale()),
            [row] if row.try_get::<_, Uuid>(0)? == self.parent => {}
            _ => return Err(Error::Protection),
        }
        // 其他写者也会在触发器内推进该行。等锁后必须用新语句取得原组快照。
        let locked = read(tx, admission, trace, self.version_lock()).await?;
        let [row] = locked.as_slice() else {
            return Err(Error::Protection);
        };
        let version: i64 = row.try_get(0)?;
        if version < 1 {
            return Err(Error::Protection);
        }
        if version != self.expected_version {
            return Err(stale());
        }
        let rows = read(tx, admission, trace, self.current()).await?;
        let current = rows
            .iter()
            .map(|row| {
                Ok(Current {
                    key: row.try_get(0)?,
                    version: row.try_get(1)?,
                    member: row.try_get(2)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        for write in self.changes(current)? {
            admission.check(trace)?;
            *trace.group_count.as_mut().ok_or(Error::Plan)? += 1;
            write.apply(tx, trace, None).await?;
        }
        Ok(())
    }
}

async fn read(
    tx: &Transaction<'_>,
    admission: &Admission,
    trace: &mut Trace,
    query: BoundSql,
) -> Result<Vec<Row>> {
    admission.check(trace)?;
    trace.record(query.statement);
    trace.driver_call_count += 1;
    let rows = tx.query_typed(&query.sql, &query.args.params()).await?;
    trace.rows(rows.len());
    Ok(rows)
}

fn difference(current: Vec<Current>, wanted: &[Uuid], max: u32) -> Result<Difference> {
    if current.len() > max as usize {
        return Err(Error::Limit);
    }
    let requested: HashSet<_> = wanted.iter().copied().collect();
    let mut existing = HashSet::new();
    let mut keys = HashSet::new();
    let mut previous = None;
    let mut remove = Vec::new();
    for (index, row) in current.into_iter().enumerate() {
        if row.version < 1
            || !keys.insert(row.key)
            || previous.is_some_and(|last| last >= row.member)
        {
            return Err(Error::Protection);
        }
        previous = Some(row.member);
        existing.insert(row.member);
        if !requested.contains(&row.member) {
            remove.push(Change {
                index,
                key: row.key,
                version: row.version,
                values: vec![json!(row.member.to_string())],
            });
        }
    }
    let add = wanted
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, id)| !existing.contains(id))
        .collect();
    Ok(Difference { remove, add })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(member: u128) -> Current {
        Current {
            key: Uuid::from_u128(1000 + member),
            version: 7,
            member: Uuid::from_u128(member),
        }
    }

    #[test]
    fn difference_keeps_original_indexes_on_each_side() {
        let wanted = [4, 3, 1].map(Uuid::from_u128);
        let diff = difference(vec![row(1), row(2), row(3)], &wanted, 3).unwrap();
        assert_eq!(diff.add, [(0, wanted[0])]);
        let [removed] = diff.remove.as_slice() else {
            panic!()
        };
        assert_eq!(
            (removed.index, removed.key, removed.version),
            (1, row(2).key, 7)
        );
        let same = difference(vec![row(1), row(3), row(4)], &wanted, 3).unwrap();
        assert!(same.remove.is_empty() && same.add.is_empty());
    }

    #[test]
    fn capacities_are_independent_and_current_must_be_complete() {
        let wanted: Vec<_> = (101..=200).map(Uuid::from_u128).collect();
        let diff = difference((1..=100).map(row).collect(), &wanted, 100).unwrap();
        assert_eq!((diff.remove.len(), diff.add.len()), (100, 100));
        assert!(matches!(
            difference((1..=101).map(row).collect(), &[], 100),
            Err(Error::Limit)
        ));
        let clear = difference(vec![row(1), row(2)], &[], 2).unwrap();
        assert_eq!(clear.remove.len(), 2);
        assert!(clear.add.is_empty());
    }

    #[test]
    fn invalid_current_never_becomes_a_write() {
        for second in [
            row(1),
            row(2),
            Current {
                key: row(2).key,
                ..row(3)
            },
            Current {
                version: 0,
                ..row(3)
            },
        ] {
            assert!(matches!(
                difference(vec![row(2), second], &[], 2),
                Err(Error::Protection)
            ));
        }
    }
}
