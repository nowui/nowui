//! 单键、有限主键集合和稳定排序后的前几项。一次读取不查总数。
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
    input, model,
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
    allowed: &'a BTreeSet<Uuid>,
    requested: Option<BTreeSet<Uuid>>,
    max_rows: usize,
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
        let (kind, requested, max_rows) = match &q.bound {
            ReadBound::One { key } => {
                trace.input_count = 1;
                let id = parse_key(input.remove(&key.input).ok_or(Error::Input)?.get())?;
                allow(&grant.filter, table, pk)?;
                let value = args.push(id, Type::UUID);
                predicate = format!(" AND {column} = {value}");
                condition_indexes.push(0);
                ("one", Some(BTreeSet::from([id])), 1)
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
            allowed,
            requested,
            max_rows,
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
        let Some(read) = Read::prepare(&self.plan, q, grant, raw, trace)? else {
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
        let mut seen = BTreeSet::new();
        let mut list = Vec::new();
        while let Some(row) = rows.try_next().await? {
            // 独立核对内部主键，拒绝超出行数、越权、重复或未请求的键。
            let key: Uuid = row.try_get(0)?;
            if list.len() >= read.max_rows
                || !read.allowed.contains(&key)
                || read
                    .requested
                    .as_ref()
                    .is_some_and(|keys| !keys.contains(&key))
                || !seen.insert(key)
            {
                return Err(Error::Database);
            }
            list.push(budget.row(&row, 1)?);
        }
        trace.rows(list.len());
        conn.release();
        output::check_scalars(&self.plan, &q.projection, list.iter())?;

        let value = if matches!(q.bound, ReadBound::One { .. }) {
            list.pop().unwrap_or(Value::Null)
        } else {
            Value::Array(list)
        };
        let mut response = json!({});
        response[&q.result] = value;
        Ok(response)
    }
}
