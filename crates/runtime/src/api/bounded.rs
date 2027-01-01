//! 唯一命中、按完整键取集合和稳定排序后的前几项。一次读取不查总数。
use futures_util::TryStreamExt;
use nowui_ir::{ApiPlan, BoundedQuery, ReadBound, UniqueMatch, quote_identifier as quote};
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

// 先校验每个原项，再按完整元组去重。不能把各列的值分别收集成集合。
fn parse_tuples(rows: Vec<&str>, keys: &[UniqueMatch]) -> Result<BTreeSet<Vec<Uuid>>> {
    let mut tuples = BTreeSet::new();
    for row in rows {
        let input::Object(mut fields) = input::object(row)?;
        let mut tuple = Vec::with_capacity(keys.len());
        for key in keys {
            let raw = fields.remove(&key.input).ok_or(Error::Input)?;
            tuple.push(parse_key(raw.get())?);
        }
        if !fields.is_empty() {
            return Err(Error::Input);
        }
        tuples.insert(tuple);
    }
    Ok(tuples)
}

struct Read<'a> {
    query: BoundSql,
    scope: RowScope<'a>,
    requested_tuples: Option<BTreeSet<Vec<Uuid>>>,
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
        let mut returned_keys = String::new();
        let mut requested_tuples = None;
        let (kind, requested_primary_keys, max_rows) = match &q.bound {
            ReadBound::One { key } => {
                trace.input_count = Some(1);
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
                trace.input_count = Some(1);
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
                trace.input_count = Some(keys.count);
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
            ReadBound::UniqueSet {
                items,
                min_items,
                max_items,
                keys: matches,
                ..
            } => {
                let raw = input.remove(items).ok_or(Error::Input)?;
                let rows = input::Items::parse(raw)?;
                trace.input_count = Some(rows.count);
                let tuples = parse_tuples(rows.checked(*min_items, *max_items)?, matches)?;
                let mut columns = Vec::new();
                let mut arrays = Vec::new();
                for (index, key) in matches.iter().enumerate() {
                    let field = keys::by_id(table, &key.field_id)?;
                    allow(&grant.filter, table, field)?;
                    columns.push(format!("m.{}", quote(&field.column)));
                    // 每个数组按同一组元组的顺序生成，unnest 按下标将各列还原成行。
                    let values = tuples.iter().map(|tuple| tuple[index]).collect();
                    arrays.push(args.push_array(values, Type::UUID_ARRAY));
                    condition_indexes.push(index);
                }
                let columns = columns.join(", ");
                predicate = format!(
                    " AND ({columns}) IN (SELECT * FROM unnest({}))",
                    arrays.join(", ")
                );
                returned_keys = format!(", ARRAY[{columns}]");
                let count = tuples.len();
                requested_tuples = Some(tuples);
                ("uniqueSet", None, count)
            }
            ReadBound::Limit { limit, .. } => {
                trace.input_count = Some(1);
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
            "SELECT {column}, json_build_object({})::text{returned_keys} FROM {} m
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
            requested_tuples,
        }))
    }
}

// 只有读完且确实没有行才能走未命中分支。异常行不能降成空结果。
fn one(mut rows: Vec<Value>, on_missing: Option<&str>) -> Result<Value> {
    match rows.pop() {
        Some(row @ Value::Object(_)) if rows.is_empty() => Ok(row),
        Some(_) => Err(Error::Database),
        None => match on_missing {
            Some(code) => Err(Error::Declared(code.to_owned())),
            None => Ok(Value::Null),
        },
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
            // 独立核对表中实际返回的键。未请求的组合或同一组合的第二行都不能交付。
            if let Some(tuples) = &mut read.requested_tuples
                && !tuples.remove(&row.try_get::<_, Vec<Uuid>>(2)?)
            {
                return Err(Error::Database);
            }
            list.push(budget.row(&row, 1)?);
        }
        trace.rows(list.len());
        conn.release();
        output::check_scalars(&self.plan, &q.model, &q.projection, list.iter())?;

        let value = match q.bound {
            ReadBound::One { .. } | ReadBound::UniqueOne { .. } => {
                one(list, q.on_missing.as_ref().map(|m| m.code.as_str()))?
            }
            _ => Value::Array(list),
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
    fn only_a_missing_required_row_raises_the_declared_error() {
        let error = Some("ROW_NOT_FOUND");
        let row = json!({"name":"a"});
        assert_eq!(one(vec![], None), Ok(Value::Null));
        assert_eq!(
            one(vec![], error),
            Err(Error::Declared("ROW_NOT_FOUND".into()))
        );
        assert_eq!(one(vec![row.clone()], error), Ok(row.clone()));
        assert_eq!(one(vec![row.clone(), row], error), Err(Error::Database));
        assert_eq!(one(vec![Value::Null], error), Err(Error::Database));
    }

    #[test]
    fn tuple_keys_preserve_pairing_and_require_every_member() {
        let span = nowui_ir::SourceSpan {
            file: "query.ts".into(),
            start: 0,
            end: 1,
        };
        let keys = ["leftId", "rightId"].map(|name| UniqueMatch {
            field_id: name.into(),
            input: name.into(),
            span: span.clone(),
            field_span: span.clone(),
            input_span: span.clone(),
            source_span: span.clone(),
        });
        let ids = [1, 2].map(Uuid::from_u128);
        let [a, b] = ids.map(|id| id.to_string());
        let first = json!({"leftId": a, "rightId": b}).to_string();
        let second = json!({"leftId": b, "rightId": a}).to_string();
        let pairs = parse_tuples(vec![&second, &first, &second], &keys).unwrap();
        assert_eq!(pairs, BTreeSet::from([ids.to_vec(), vec![ids[1], ids[0]]]));

        for invalid in [
            json!({"leftId": a}),
            json!({"leftId": a, "rightId": null}),
            json!({"leftId": a, "rightId": b, "extra": 0}),
        ] {
            assert_eq!(
                parse_tuples(vec![&first, &invalid.to_string()], &keys),
                Err(Error::Input)
            );
        }
    }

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
