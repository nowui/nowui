//! 先在获准输入上按键分组，数据库按未转成文本的合计排序并限量。
use nowui_ir::{AggregateQuery, quote_identifier as quote};
use serde_json::{Value, json};
use tokio_postgres::{Row, types::Type};
use uuid::Uuid;

use super::{
    Api, Error, Grant, Outcome, Result, Trace,
    access::allow,
    admission::Admission,
    db::{Bindings, BoundSql},
    filter::RowFilters,
    input, model,
    read::direct,
    trace::Statement,
};

// PostgreSQL 对 bigint 求和得到 numeric。两种分组读取都按十进制检查 Int64 范围。
fn integer_sum(decimal: &str) -> Result<i64> {
    decimal.parse().map_err(|_| Error::Limit)
}

pub(super) fn totals(row: &Row) -> Result<(Uuid, i64, i64)> {
    let sum = integer_sum(row.try_get(2)?)?;
    Ok((row.try_get(0)?, row.try_get(1)?, sum))
}

impl Api {
    pub(super) fn aggregate_sql(
        &self,
        q: &AggregateQuery,
        grant: &Grant,
        raw: &str,
    ) -> Result<BoundSql> {
        if !input::object(raw)?.0.is_empty() {
            return Err(Error::Input);
        }
        let table = model(&self.plan, &q.model)?;
        let key = direct(table, &q.aggregate.key, &grant.aggregate)?;
        let sum = direct(table, &q.aggregate.sum, &grant.aggregate)?;
        allow(&grant.read, table, key)?;
        allow(&grant.order, table, key)?;
        allow(&grant.order, table, sum)?;

        let mut args = Bindings::default();
        let mut indexes = Vec::new();
        let source =
            RowFilters::new(grant, &mut args, &mut indexes, 0).source(table, &q.conditions)?;
        let limit = args.push(i64::from(q.limit), Type::INT8);
        let group_key = quote(&key.column);
        let value = quote(&sum.column);
        let sql = format!(
            "SELECT g.group_key, g.row_count, g.total::text
             FROM (
                SELECT c.{group_key} AS group_key, count(*) AS row_count, sum(c.{value}) AS total
                {source} GROUP BY c.{group_key}
             ) g
             ORDER BY g.total DESC, g.group_key ASC LIMIT {limit}"
        );
        let statement = Statement::read(
            "aggregate",
            vec![key.name.clone(), sum.name.clone()],
            indexes,
            &args,
        );
        Ok(BoundSql {
            sql,
            args,
            statement,
        })
    }

    pub(super) async fn aggregate(
        &self,
        q: &AggregateQuery,
        grant: &Grant,
        raw: &str,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Value> {
        let query = self.aggregate_sql(q, grant, raw)?;
        let mut conn = admission.acquire(&self.pool, trace).await?;
        trace.outcome = Outcome::Failed;
        trace.record(query.statement);
        trace.driver_call_count += 1;
        let rows = conn
            .client()
            .query_typed(&query.sql, &query.args.params())
            .await?;
        trace.rows(rows.len());
        conn.release();

        if rows.len() > q.limit as usize {
            return Err(Error::Database);
        }
        let mut list = Vec::with_capacity(rows.len());
        for row in rows {
            let (key, count, sum) = totals(&row)?;
            if count < 1 {
                return Err(Error::Database);
            }
            list.push(json!({
                (q.key_name.as_str()): key.to_string(),
                (q.aggregate.count_name.as_str()): count.to_string(),
                (q.aggregate.sum_name.as_str()): sum.to_string(),
            }));
        }
        Ok(json!({(q.result.as_str()): list}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sums_are_exact_beyond_safe_javascript_integers_and_reject_overflow() {
        assert_eq!(integer_sum("9007199254740993"), Ok(9_007_199_254_740_993));
        assert_eq!(integer_sum("9223372036854775807"), Ok(i64::MAX));
        assert_eq!(integer_sum("9223372036854775808"), Err(Error::Limit));
        assert_eq!(integer_sum("-9223372036854775808"), Ok(i64::MIN));
        assert_eq!(integer_sum("-9223372036854775809"), Err(Error::Limit));
    }
}
