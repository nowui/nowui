//! 仅供隔离样本显式调用。只读事务中解释一段生成语句，不接收外部 SQL。
use super::{Api, Error, Grant, MAX_REQUEST_BYTES, Result, Trace, input, trace::Verification};
use nowui_ir::Action;
use serde_json::{Value, json};
use tokio_postgres::IsolationLevel;

// 原始计划的条件、输出表达式、对象名和错误都可能含参数，只取节点类型和必要数值。
fn node(raw: &Value, remaining: &mut usize) -> Result<Value> {
    *remaining = remaining.checked_sub(1).ok_or(Error::Limit)?;
    let kind = match raw["Node Type"].as_str().ok_or(Error::Database)? {
        name @ ("Aggregate" | "Bitmap Heap Scan" | "Bitmap Index Scan" | "Function Scan"
        | "Gather" | "Gather Merge" | "Hash" | "Hash Join" | "Incremental Sort"
        | "Index Only Scan" | "Index Scan" | "Limit" | "Materialize" | "Memoize"
        | "Merge Join" | "ModifyTable" | "Nested Loop" | "Result" | "Seq Scan" | "Sort"
        | "Subquery Scan" | "WindowAgg") => name,
        _ => "Other",
    };
    let mut out = json!({"Node Type":kind});
    for key in [
        "Plan Rows",
        "Total Cost",
        "Actual Rows",
        "Actual Loops",
        "Rows Removed by Filter",
        "Rows Removed by Join Filter",
        "Shared Hit Blocks",
        "Shared Read Blocks",
        "Temp Read Blocks",
        "Temp Written Blocks",
    ] {
        if let Some(value) = raw.get(key) {
            if !value.is_number() {
                return Err(Error::Database);
            }
            out[key] = value.clone();
        }
    }
    if let Some(plans) = raw.get("Plans") {
        let children = plans.as_array().ok_or(Error::Database)?;
        out["Plans"] = Value::Array(
            children
                .iter()
                .map(|child| node(child, remaining))
                .collect::<Result<_>>()?,
        );
    }
    Ok(out)
}

impl Api {
    pub async fn explain(&self, grant: &Grant, stage: &str, body: &[u8]) -> Result<Value> {
        let op = self
            .plan
            .operations
            .iter()
            .find(|op| op.id == grant.operation_id)
            .ok_or(Error::Forbidden)?;
        if body.len() > MAX_REQUEST_BYTES || body.len() > self.plan.max_request_bytes as usize {
            return Err(Error::Limit);
        }
        let rows = input::split(
            &op.action,
            std::str::from_utf8(body).map_err(|_| Error::Input)?,
        )?;
        let mut trace = Trace::start(&self.plan.build_id, &op.id);
        let admission = self.authorize(op, &mut trace).await?;
        let mut conn = admission.acquire(&self.pool, &mut trace).await?;
        let tx = conn
            .client()
            .build_transaction()
            .read_only(true)
            .isolation_level(IsolationLevel::RepeatableRead)
            .start()
            .await?;

        // 只有只读查询才能执行 ANALYZE。更新只请求估算，永不进入业务写入流程。
        let (analyzed, targets) = match &op.action {
            Action::Query(q) if stage == "page" => (true, vec![self.page_sql(q, grant, rows[0])?]),
            Action::GroupedQuery(q) => (
                true,
                vec![
                    self.group_sql(q, grant, rows[0], stage, &tx, &mut trace)
                        .await?,
                ],
            ),
            Action::Command(cmd) if stage == "update" => (
                false,
                self.updates(cmd, grant, &rows)?
                    .into_iter()
                    .map(|write| write.query)
                    .collect(),
            ),
            _ => return Err(Error::Input),
        };
        let options = if analyzed {
            "ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON"
        } else {
            "FORMAT JSON"
        };
        let mut plans = Vec::new();
        let mut remaining = 256;
        for target in targets {
            admission.check(&mut trace)?;
            let sql = format!("EXPLAIN ({options}) {}", target.sql);
            let row = tx.query_typed_one(&sql, &target.args.params()).await?;
            let plan: Value = row.try_get(0)?;
            let root = node(&plan[0]["Plan"], &mut remaining)?;
            plans.push(json!({"statement":target.statement,"root":root}));
        }
        tx.rollback().await?;
        conn.release();
        admission.check(&mut trace)?;
        let Verification::Checked {
            verification_id, ..
        } = trace.verification
        else {
            return Err(Error::Protection);
        };
        Ok(
            json!({"kind":"explain","sampleId":trace.trace_id,"buildId":trace.build_id,
            "operationId":trace.operation_id,"verificationId":verification_id,
            "inputCount":rows.len(),"analyzed":analyzed,"preparation":trace.statements,"plans":plans}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn omits_conditions_and_nested_raw_values() {
        let raw = json!({"Node Type":"Sort","Sort Key":["private"],"Plans":[
            {"Node Type":"Seq Scan","Actual Rows":4,"Actual Loops":1,"Filter":"private","Relation Name":"private"}
        ]});
        let mut remaining = 2;
        let safe = node(&raw, &mut remaining).unwrap();
        assert_eq!(safe["Plans"][0]["Actual Rows"], 4);
        assert!(!safe.to_string().contains("private"));
        assert_eq!(remaining, 0);
        assert_eq!(node(&raw, &mut remaining), Err(Error::Limit));
    }
}
