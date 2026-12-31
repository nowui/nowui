//! 唯一命中、有限主键集合和稳定排序后的前几项。一次读取不查总数。
use futures_util::TryStreamExt;
use nowui_ir::{ApiPlan, BoundedQuery, ReadBound, quote_identifier as quote};
use serde_json::{Value, json};
use std::{collections::BTreeSet, pin::pin};
use tokio_postgres::types::Type;
use uuid::Uuid;

use super::{
    Api, Error, Grant, Outcome, Result, Trace,
    access::allow,
    admission::Admission,
    db::{Bindings, BoundSql},
    input, keys, model,
    output::{self, ReadBudget},
    primary_key,
    read::{direct, json_entry, order},
    trace::Statement,
};

fn parse_key(raw: &str) -> Result<Uuid> {
    let value: String = serde_json::from_str(raw).map_err(|_| Error::Input)?;
    input::key(&value)
}

struct Read<'a> {
    query: BoundSql,
    scope: RowScope<'a>,
}

// 行范围始终按本表主键核对。仅直接按主键查找时，输入值也是允许返回的主键。
struct RowScope<'a> {
    allowed: &'a BTreeSet<Uuid>,
    requested_primary_keys: Option<BTreeSet<Uuid>>,
    max_rows: usize,
    seen: BTreeSet<Uuid>,
}

impl RowScope<'_> {
    fn check(&mut self, key: Uuid) -> Result<()> {
        if self.seen.len() >= self.max_rows
            || !self.allowed.contains(&key)
            || self
                .requested_primary_keys
                .as_ref()
                .is_some_and(|keys| !keys.contains(&key))
            || !self.seen.insert(key)
        {
            return Err(Error::Database);
        }
        Ok(())
    }
}

impl<'a> Read<'a> {
    fn prepare(
        plan: &ApiPlan,
        q: &BoundedQuery,
        grant: &'a Grant,
        raw: &str,
        trace: &mut Trace,
    ) -> Result<Option<Self>> {
        let input::Object(mut input) = input::object(raw)?;
        let table = model(plan, &q.model)?;
        let pk = primary_key(table)?;
        let column = format!("m.{}", quote(&pk.column));
        let mut args = Bindings::default();
        let mut condition_indexes = Vec::new();
        let mut predicate = String::new();
        let mut limit_sql = String::new();
        let (kind, requested_primary_keys, max_rows) = match &q.bound {
            ReadBound::One { key } => {
                trace.input_count = 1;
                let id = parse_key(input.remove(&key.input).ok_or(Error::Input)?.get())?;
                allow(&grant.filter, table, pk)?;
                let value = args.push(id, Type::UUID);
                predicate = format!(" AND {column} = {value}");
                condition_indexes.push(0);
                ("one", Some(BTreeSet::from([id])), 1)
            }
            ReadBound::UniqueOne {
                keys: matches,
                predicate: condition,
                ..
            } => {
                trace.input_count = 1;
                for (index, key) in matches.iter().enumerate() {
                    let field = keys::by_id(table, &key.field_id)?;
                    let id = parse_key(input.remove(&key.input).ok_or(Error::Input)?.get())?;
                    allow(&grant.filter, table, field)?;
                    let value = args.push(id, Type::UUID);
                    predicate.push_str(&format!(" AND m.{} = {value}", quote(&field.column)));
                    condition_indexes.push(index);
                }
                if let Some(field) = keys::null_field(table, condition.as_ref())? {
                    allow(&grant.filter, table, field)?;
                    predicate.push_str(&format!(" AND m.{} IS NULL", quote(&field.column)));
                    condition_indexes.push(matches.len());
                }
                // 即使保护异常，也只需第二行就能判定结果违反唯一命中合同。
                limit_sql = " LIMIT 2".into();
                ("uniqueOne", None, 1)
            }
            ReadBound::KeySet {
                key,
                min_items,
                max_items,
            } => {
                let raw = input.remove(&key.input).ok_or(Error::Input)?;
                let keys = input::Items::parse(raw)?;
                trace.input_count = keys.count;
                let ids = keys
                    .checked(*min_items, *max_items)?
                    .into_iter()
                    .map(parse_key)
                    .collect::<Result<BTreeSet<_>>>()?;
                allow(&grant.filter, table, pk)?;
                let count = ids.len();
                let values = args.push_array(ids.iter().copied().collect(), Type::UUID_ARRAY);
                predicate = format!(" AND {column} = ANY({values})");
                condition_indexes.push(0);
                ("keySet", Some(ids), count)
            }
            ReadBound::Limit { limit, .. } => {
                trace.input_count = 1;
                let n = args.push(i64::from(*limit), Type::INT8);
                limit_sql = format!(" LIMIT {n}");
                ("limit", None, *limit as usize)
            }
        };
        if !input.is_empty() {
            return Err(Error::Input);
        }

        let allowed = grant.keys(table)?;
        let mut fields = Vec::new();
        let mut entries = Vec::new();
        for output in &q.projection {
            let field = direct(table, &output.field, &grant.read)?;
            let source = format!("m.{}", quote(&field.column));
            entries.push(json_entry(&source, field, &output.name, &mut args));
            fields.push(field.name.clone());
        }
        let sort = if q.order_by.is_empty() {
            String::new()
        } else {
            format!(" ORDER BY {}", order(table, &q.order_by, grant, "m")?)
        };
        // 空集仍要通过行范围、筛选、展示和排序授权。
        if max_rows == 0 {
            return Ok(None);
        }
        let scope = args.push_array(allowed.iter().copied().collect(), Type::UUID_ARRAY);
        let sql = format!(
            "SELECT {column}, json_build_object({})::text FROM {} m
             WHERE {column} = ANY({scope}){predicate}{sort}{limit_sql}",
            entries.join(", "),
            quote(&table.table)
        );
        let statement = Statement::read(kind, fields, condition_indexes, &args);
        Ok(Some(Self {
            query: BoundSql {
                sql,
                args,
                statement,
            },
            scope: RowScope {
                allowed,
                requested_primary_keys,
                max_rows,
                seen: BTreeSet::new(),
            },
        }))
    }
}

impl Api {
    pub(super) async fn bounded(
        &self,
        q: &BoundedQuery,
        grant: &Grant,
        raw: &str,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Value> {
        let Some(mut read) = Read::prepare(&self.plan, q, grant, raw, trace)? else {
            return Ok(json!({(q.result.as_str()): []}));
        };
        let query = read.query;
        let mut conn = admission.acquire(&self.pool, trace).await?;
        trace.outcome = Outcome::Failed;
        trace.record(query.statement);
        trace.driver_call_count += 1;
        let mut rows = pin!(
            conn.client()
                .query_typed_raw(&query.sql, query.args.params())
                .await?
        );
        let mut budget = ReadBudget::default();
        let mut list = Vec::new();
        while let Some(row) = rows.try_next().await? {
            read.scope.check(row.try_get(0)?)?;
            list.push(budget.row(&row, 1)?);
        }
        trace.rows(list.len());
        conn.release();
        output::check_scalars(&self.plan, &q.projection, list.iter())?;

        let value = if matches!(q.bound, ReadBound::One { .. } | ReadBound::UniqueOne { .. }) {
            list.pop().unwrap_or(Value::Null)
        } else {
            Value::Array(list)
        };
        let mut response = json!({});
        response[&q.result] = value;
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unique_lookup_rejects_an_invisible_row_or_a_second_visible_row() {
        let [first, second, hidden] = [1, 2, 3].map(Uuid::from_u128);
        let mut scope = RowScope {
            allowed: &BTreeSet::from([first, second]),
            requested_primary_keys: None,
            max_rows: 1,
            seen: BTreeSet::new(),
        };
        assert_eq!(scope.check(hidden), Err(Error::Database));
        scope.check(first).unwrap();
        assert_eq!(scope.check(second), Err(Error::Database));
    }

    #[test]
    fn primary_key_set_checks_both_request_and_visibility() {
        let [first, second, hidden, extra] = [1, 2, 3, 4].map(Uuid::from_u128);
        let mut scope = RowScope {
            allowed: &BTreeSet::from([first, second, extra]),
            requested_primary_keys: Some(BTreeSet::from([first, second, hidden])),
            max_rows: 3,
            seen: BTreeSet::new(),
        };
        assert_eq!(scope.check(hidden), Err(Error::Database));
        assert_eq!(scope.check(extra), Err(Error::Database));
        scope.check(second).unwrap();
        assert_eq!(scope.check(second), Err(Error::Database));
    }
}
