//! 在获准输入上计算分组结果或无分组总计。计数和合计共用同一条语句。
use nowui_ir::{AggregateQuery, ExtremumKind, Field, TotalQuery, quote_identifier as quote};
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

// PostgreSQL 对 bigint 求和得到 numeric。按十进制检查 Int64 范围。
fn integer_sum(decimal: &str) -> Result<i64> {
    decimal.parse().map_err(|_| Error::Limit)
}

pub(super) fn totals(row: &Row) -> Result<(Uuid, i64, i64)> {
    let sum = integer_sum(row.try_get(2)?)?;
    Ok((row.try_get(0)?, row.try_get(1)?, sum))
}

fn sum_value(decimal: Option<&str>, nullable: bool) -> Result<Value> {
    match decimal {
        Some(n) => Ok(Value::String(integer_sum(n)?.to_string())),
        None if nullable => Ok(Value::Null),
        None => Err(Error::Database),
    }
}

// 无分组总计的来源列非空，只有零行时合计才应为空。相抵为零仍有贡献。
fn total_sum(count: i64, decimal: Option<&str>) -> Result<Value> {
    if count < 0 || (count == 0) != decimal.is_none() {
        return Err(Error::Database);
    }
    sum_value(decimal, true)
}

// 极值沿用原整数的可空性和范围。没有非空贡献时不能用创建默认值代替 NULL。
fn extremum(field: &Field, value: Option<i64>) -> Result<Value> {
    match value {
        Some(n) if input::integer_range(field).contains(&n) => Ok(Value::from(n)),
        None if field.nullable => Ok(Value::Null),
        _ => Err(Error::Database),
    }
}

pub(super) struct AggregateFields<'a> {
    sum: &'a Field,
    extrema: Vec<&'a Field>,
}

impl Api {
    pub(super) fn aggregate_sql(
        &self,
        q: &AggregateQuery,
        grant: &Grant,
        raw: &str,
    ) -> Result<(BoundSql, AggregateFields<'_>)> {
        if !input::object(raw)?.0.is_empty() {
            return Err(Error::Input);
        }
        let table = model(&self.plan, &q.model)?;
        let key = direct(table, &q.aggregate.key, &grant.aggregate)?;
        let sum = direct(table, &q.aggregate.sum, &grant.aggregate)?;
        allow(&grant.read, table, key)?;
        allow(&grant.order, table, key)?;
        allow(&grant.order, table, sum)?;

        // 内外两层按同一投影序号取值。公开别名不进入 SQL，同源的两次运算分别保留。
        let mut columns = vec![key.name.clone(), sum.name.clone()];
        let mut extrema = Vec::with_capacity(q.extrema.len());
        let mut aggregates = String::new();
        let mut outputs = String::new();
        for (index, item) in q.extrema.iter().enumerate() {
            let field = direct(table, &item.field, &grant.aggregate)?;
            let function = match item.kind {
                ExtremumKind::Min => "min",
                ExtremumKind::Max => "max",
            };
            let column = quote(&field.column);
            aggregates.push_str(&format!(", {function}(c.{column}) AS v{index}"));
            outputs.push_str(&format!(", g.v{index}"));
            columns.push(field.name.clone());
            extrema.push(field);
        }

        let mut args = Bindings::default();
        let mut indexes = Vec::new();
        let source =
            RowFilters::new(grant, &mut args, &mut indexes, 0).source(table, &q.conditions)?;
        let limit = args.push(i64::from(q.limit), Type::INT8);
        let group_key = quote(&key.column);
        let value = quote(&sum.column);
        let sql = format!(
            "SELECT g.group_key, g.row_count, g.total::text{outputs}
             FROM (
                SELECT c.{group_key} AS group_key, count(*) AS row_count, sum(c.{value}) AS total{aggregates}
                {source} GROUP BY c.{group_key}
             ) g
             ORDER BY g.total DESC NULLS LAST, g.group_key ASC LIMIT {limit}"
        );
        let statement = Statement::read("aggregate", columns, indexes, &args);
        let query = BoundSql {
            sql,
            args,
            statement,
        };
        Ok((query, AggregateFields { sum, extrema }))
    }

    pub(super) fn total_sql(&self, q: &TotalQuery, grant: &Grant, raw: &str) -> Result<BoundSql> {
        if !input::object(raw)?.0.is_empty() {
            return Err(Error::Input);
        }
        let table = model(&self.plan, &q.model)?;
        let sum = direct(table, &q.sum, &grant.aggregate)?;
        let mut args = Bindings::default();
        let mut indexes = Vec::new();
        let source =
            RowFilters::new(grant, &mut args, &mut indexes, 0).source(table, &q.conditions)?;
        let column = quote(&sum.column);
        Ok(BoundSql {
            sql: format!("SELECT count(*), sum(c.{column})::text {source}"),
            statement: Statement::read("total", vec![sum.name.clone()], indexes, &args),
            args,
        })
    }

    async fn aggregate_rows(
        &self,
        query: BoundSql,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Vec<Row>> {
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
        Ok(rows)
    }

    pub(super) async fn total(
        &self,
        q: &TotalQuery,
        grant: &Grant,
        raw: &str,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Value> {
        let query = self.total_sql(q, grant, raw)?;
        let rows = self.aggregate_rows(query, admission, trace).await?;
        let [row] = rows.as_slice() else {
            return Err(Error::Database);
        };
        let count: i64 = row.try_get(0)?;
        let sum = total_sum(count, row.try_get(1)?)?;
        Ok(json!({(q.result.as_str()): [{
            (q.count_name.as_str()): count.to_string(),
            (q.sum_name.as_str()): sum,
        }]}))
    }

    pub(super) async fn aggregate(
        &self,
        q: &AggregateQuery,
        grant: &Grant,
        raw: &str,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Value> {
        let (query, fields) = self.aggregate_sql(q, grant, raw)?;
        let rows = self.aggregate_rows(query, admission, trace).await?;
        if rows.len() > q.limit as usize {
            return Err(Error::Database);
        }
        let mut list = Vec::with_capacity(rows.len());
        for row in rows {
            let key: Uuid = row.try_get(0)?;
            let count: i64 = row.try_get(1)?;
            let sum = sum_value(row.try_get(2)?, fields.sum.nullable)?;
            if count < 1 {
                return Err(Error::Database);
            }
            let mut group = json!({
                (q.key_name.as_str()): key.to_string(),
                (q.aggregate.count_name.as_str()): count.to_string(),
                (q.aggregate.sum_name.as_str()): sum,
            });
            for (index, (item, field)) in q.extrema.iter().zip(&fields.extrema).enumerate() {
                group[&item.name] = extremum(field, row.try_get(3 + index)?)?;
            }
            list.push(group);
        }
        Ok(json!({(q.result.as_str()): list}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn total_requires_a_sum_exactly_when_rows_contribute() {
        assert_eq!(total_sum(0, None), Ok(Value::Null));
        assert_eq!(total_sum(2, Some("0")), Ok(json!("0")));
        assert_eq!(total_sum(0, Some("0")), Err(Error::Database));
        assert_eq!(total_sum(1, None), Err(Error::Database));
        assert_eq!(total_sum(-1, Some("1")), Err(Error::Database));
    }

    #[test]
    fn sum_distinguishes_zero_from_no_contribution() {
        assert_eq!(sum_value(Some("0"), true), Ok(json!("0")));
        assert_eq!(sum_value(Some("-16"), true), Ok(json!("-16")));
        assert_eq!(sum_value(None, true), Ok(Value::Null));
        assert_eq!(sum_value(None, false), Err(Error::Database));
    }

    #[test]
    fn sums_are_exact_beyond_safe_javascript_integers_and_reject_overflow() {
        assert_eq!(integer_sum("9007199254740993"), Ok(9_007_199_254_740_993));
        assert_eq!(integer_sum("9223372036854775807"), Ok(i64::MAX));
        assert_eq!(integer_sum("9223372036854775808"), Err(Error::Limit));
        assert_eq!(integer_sum("-9223372036854775808"), Ok(i64::MIN));
        assert_eq!(integer_sum("-9223372036854775809"), Err(Error::Limit));
    }
}
