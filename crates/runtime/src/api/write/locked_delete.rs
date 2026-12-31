//! 先核实所有候选归属，再按父主键统一顺序加锁，最后以新语句复核并删除。
use super::{
    Admission, Bindings, BoundSql, Change, Error, Field, Model, Relation, Result, Statement, Trace,
};
use nowui_ir::quote_identifier as quote;
use std::collections::HashMap;
use tokio_postgres::{Transaction, types::Type};
use uuid::Uuid;

pub(super) struct Queries {
    check: BoundSql,
    acquire: BoundSql,
    delete: BoundSql,
}

// 编号跟随原项第一次出现的位置。取锁顺序只由数据库主键决定。
fn resources(parents: &[Uuid]) -> (Vec<Uuid>, Vec<Vec<usize>>) {
    let mut positions = HashMap::new();
    let mut keys = Vec::new();
    let mut sources: Vec<Vec<usize>> = Vec::new();
    for (index, &id) in parents.iter().enumerate() {
        let resource = positions.entry(id).or_insert_with(|| {
            keys.push(id);
            sources.push(Vec::new());
            keys.len() - 1
        });
        sources[*resource].push(index);
    }
    (keys, sources)
}

fn acquire(scope: &Relation<'_>, parents: &[Uuid]) -> BoundSql {
    let (keys, sources) = resources(parents);
    let mut args = Bindings::default();
    let ids = args.push_array(keys, Type::UUID_ARRAY);
    let table = quote(&scope.parent.table);
    let key = quote(&scope.key.column);
    let sql = format!(
        "SELECT s.n FROM {table} AS p
         JOIN unnest({ids}) WITH ORDINALITY AS s(k,n) ON p.{key}=s.k
         ORDER BY p.{key} ASC FOR UPDATE OF p"
    );
    let mut statement =
        Statement::write("lockAcquire", vec![scope.key.name.clone()], vec![], &args);
    statement.resource_input_indexes = Some(sources);
    BoundSql {
        sql,
        args,
        statement,
    }
}

pub(super) fn prepare(
    table: &Model,
    key: &Field,
    version: &Field,
    scope: Relation<'_>,
    items: Vec<Change>,
    parents: Vec<Uuid>,
) -> Queries {
    let acquire = acquire(&scope, &parents);
    let mut args = Bindings::default();
    let keys = args.push_array(items.iter().map(|r| r.key).collect(), Type::UUID_ARRAY);
    let versions = args.push_array(items.iter().map(|r| r.version).collect(), Type::INT8_ARRAY);
    let parents = args.push_array(parents, Type::UUID_ARRAY);
    // 同一序号的主键、版本和归属必须在同一行匹配，不能把三个数组独立匹配。
    let source = format!("unnest({keys}, {versions}, {parents}) WITH ORDINALITY AS s(k,v,p,n)");
    let matched = format!(
        "t.{}=s.k AND t.{}=s.v AND t.{}=s.p",
        quote(&key.column),
        quote(&version.column),
        quote(&scope.foreign.column)
    );
    let table = quote(&table.table);
    let query = |kind, sql| BoundSql {
        sql,
        statement: Statement::write(
            kind,
            vec![
                key.name.clone(),
                version.name.clone(),
                scope.foreign.name.clone(),
            ],
            (0..items.len()).collect(),
            &args,
        ),
        args: args.clone(),
    };
    Queries {
        check: query(
            "lockCheck",
            format!("SELECT s.n FROM {table} AS t JOIN {source} ON {matched}"),
        ),
        acquire,
        delete: query(
            "delete",
            format!("DELETE FROM {table} AS t USING {source} WHERE {matched} RETURNING s.n"),
        ),
    }
}

impl Queries {
    pub(super) async fn apply(
        self,
        tx: &Transaction<'_>,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<()> {
        // READ COMMITTED 下，等锁结束后的 DELETE 使用新快照和同一组原始参数。
        for query in [self.check, self.acquire, self.delete] {
            admission.check(trace)?;
            trace.record(query.statement);
            trace.driver_call_count += 1;
            let rows = tx.query_typed(&query.sql, &query.args.params()).await?;
            trace.rows(rows.len());
            let statement = trace.statements.last_mut().ok_or(Error::Plan)?;
            let ordinals = rows
                .iter()
                .map(|row| row.try_get(0))
                .collect::<std::result::Result<Vec<i64>, _>>()?;
            confirm(statement, ordinals)?;
        }
        Ok(())
    }
}

// 只接受本条 SQL 返回的原项或资源序号。完整读完后即使缺项，也先记录实际命中。
fn confirm(statement: &mut Statement, ordinals: Vec<i64>) -> Result<()> {
    let resources = statement.resource_input_indexes.as_ref();
    let count = resources.map_or(statement.input_indexes.len(), Vec::len);
    let mut seen = vec![false; count];
    let mut indexes = Vec::with_capacity(ordinals.len());
    for ordinal in ordinals {
        if !(1..=count as i64).contains(&ordinal) {
            return Err(Error::Conflict);
        }
        let index = ordinal as usize - 1;
        if seen[index] {
            return Err(Error::Conflict);
        }
        seen[index] = true;
        indexes.push(index);
    }
    if resources.is_some() {
        statement.acquired_resource_indexes = Some(indexes);
    } else {
        indexes.sort_unstable();
        statement.matched_indexes = indexes;
    }
    if seen.contains(&false) {
        return Err(Error::Conflict);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_parents_preserve_sources_and_observed_lock_order() {
        let first = Uuid::from_u128(2);
        let second = Uuid::from_u128(1);
        let (keys, indexes) = resources(&[first, second, second]);
        assert_eq!(keys, [first, second]);
        assert_eq!(indexes, [vec![0], vec![1, 2]]);
        let mut step = Statement::write("lockAcquire", vec![], vec![], &Bindings::default());
        step.resource_input_indexes = Some(indexes);
        assert!(step.acquired_resource_indexes.is_none());
        confirm(&mut step, vec![2, 1]).unwrap();
        assert_eq!(step.acquired_resource_indexes, Some(vec![1, 0]));
        assert!(step.matched_indexes.is_empty());
    }

    #[test]
    fn missing_or_repeated_matches_cannot_finish_a_step() {
        let mut step = Statement::write("delete", vec![], vec![0, 1], &Bindings::default());
        assert_eq!(confirm(&mut step, vec![2]), Err(Error::Conflict));
        assert_eq!(step.matched_indexes, [1]);
        let mut lock = Statement::write("lockAcquire", vec![], vec![], &Bindings::default());
        lock.resource_input_indexes = Some(vec![vec![0], vec![1]]);
        for invalid in [vec![1, 1], vec![0, 2], vec![3]] {
            assert_eq!(confirm(&mut lock, invalid), Err(Error::Conflict));
            assert!(lock.acquired_resource_indexes.is_none());
        }
        assert_eq!(confirm(&mut lock, vec![]), Err(Error::Conflict));
        assert_eq!(lock.acquired_resource_indexes, Some(vec![]));
    }
}
