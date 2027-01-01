//! 仅供隔离样本显式调用。只读事务中解释一段生成语句，不接收外部 SQL。
use super::{Api, Error, Grant, MAX_REQUEST_BYTES, Result, Trace, input, trace::Verification};
use crate::api::capacity;
use nowui_ir::Action;
use serde_json::{Value, json};
use tokio_postgres::IsolationLevel;

const SORT_METHODS: [&str; 4] = [
    "top-N heapsort",
    "quicksort",
    "external sort",
    "external merge",
];

fn sort_method(raw: &Value) -> Result<&str> {
    let method = raw.as_str().ok_or(Error::Database)?;
    Ok(if SORT_METHODS.contains(&method) {
        method
    } else {
        "Other"
    })
}

fn sort_stats(raw: &Value, out: &mut Value) -> Result<()> {
    // 未执行的节点可能没有统计，不能补零。空间沿用 PostgreSQL 的 kB 单位。
    if let Some(method) = raw.get("Sort Method") {
        out["Sort Method"] = json!(sort_method(method)?);
        out["Sort Space Type"] = json!(match raw["Sort Space Type"].as_str() {
            Some(kind @ ("Memory" | "Disk")) => kind,
            _ => return Err(Error::Database),
        });
        out["Sort Space Used"] = json!(raw["Sort Space Used"].as_u64().ok_or(Error::Database)?);
    }
    Ok(())
}

fn incremental_sort_stats(raw: &Value, out: &mut Value) -> Result<()> {
    for group in ["Full-sort Groups", "Pre-sorted Groups"] {
        let Some(stats) = raw.get(group) else {
            continue;
        };
        let methods = stats["Sort Methods Used"]
            .as_array()
            .ok_or(Error::Database)?;
        if methods.len() > SORT_METHODS.len() {
            return Err(Error::Limit);
        }
        let methods = methods
            .iter()
            .map(sort_method)
            .collect::<Result<Vec<_>>>()?;
        out[group] = json!({
            "Group Count": stats["Group Count"].as_u64().ok_or(Error::Database)?,
            "Sort Methods Used": methods,
        });
        for kind in ["Sort Space Memory", "Sort Space Disk"] {
            if let Some(space) = stats.get(kind) {
                for key in ["Average Sort Space Used", "Peak Sort Space Used"] {
                    out[group][kind][key] = json!(space[key].as_u64().ok_or(Error::Database)?);
                }
            }
        }
    }
    Ok(())
}

// 原始计划的条件、输出表达式、对象名和错误都可能含参数，只取白名单内的枚举和必要数值。
fn node(raw: &Value, remaining: &mut usize) -> Result<Value> {
    *remaining = remaining.checked_sub(1).ok_or(Error::Limit)?;
    let kind = match raw["Node Type"].as_str().ok_or(Error::Database)? {
        name @ ("Aggregate" | "Bitmap Heap Scan" | "Bitmap Index Scan" | "Function Scan"
        | "Gather" | "Gather Merge" | "Hash" | "Hash Join" | "Incremental Sort"
        | "Index Only Scan" | "Index Scan" | "Limit" | "Materialize" | "Memoize"
        | "LockRows" | "Merge Join" | "ModifyTable" | "Nested Loop" | "Result"
        | "Seq Scan" | "Sort" | "Subquery Scan" | "WindowAgg") => name,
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
    match kind {
        "Sort" => sort_stats(raw, &mut out)?,
        "Incremental Sort" => incremental_sort_stats(raw, &mut out)?,
        _ => {}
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
        let _permit = capacity::admit(&capacity::process().background, body.len())?;
        capacity::read(self.explain_once(grant, stage, body)).await
    }

    async fn explain_once(&self, grant: &Grant, stage: &str, body: &[u8]) -> Result<Value> {
        let op = self
            .plan
            .operations
            .iter()
            .find(|op| op.id == grant.operation_id)
            .ok_or(Error::Forbidden)?;
        if body.len() > MAX_REQUEST_BYTES || body.len() > self.plan.max_request_bytes as usize {
            return Err(Error::Limit);
        }
        let mut trace = Trace::start(&self.plan.build_id, &op.id);
        let request = input::split(
            &op.action,
            std::str::from_utf8(body).map_err(|_| Error::Input)?,
            &mut trace,
        )?;
        let rows = &request.rows;
        let admission = self.authorize(op, &mut trace).await?;
        // 更新先按真实赋值列核权、分组并生成估算目标，超限不占用连接。
        let estimates = match request.update {
            Some(cmd) if stage == "update" => {
                Some(self.updates(cmd, grant, rows, &mut trace)?.estimates()?)
            }
            Some(_) => return Err(Error::Input),
            None => None,
        };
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
            Action::AggregateQuery(q) if stage == "aggregate" => {
                let (query, _) = self.aggregate_sql(q, grant, rows[0])?;
                (true, vec![query])
            }
            Action::TotalQuery(q) if stage == "total" => {
                (true, vec![self.total_sql(q, grant, rows[0])?])
            }
            Action::GroupedQuery(q) => (
                true,
                vec![
                    self.group_sql(q, grant, rows[0], stage, &tx, &mut trace)
                        .await?,
                ],
            ),
            Action::Command(_) | Action::VariantCommand(_) => {
                (false, estimates.ok_or(Error::Plan)?)
            }
            _ => return Err(Error::Input),
        };
        let options = if analyzed {
            "ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON"
        } else {
            "FORMAT JSON"
        };
        let mut plans = Vec::new();
        let mut remaining = 256;
        let mut explain_calls = 0usize;
        for target in targets {
            admission.check(&mut trace)?;
            let sql = format!("EXPLAIN ({options}) {}", target.sql);
            explain_calls += 1;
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
        let mut sample = json!({
            "kind": "explain",
            "sampleId": trace.trace_id,
            "buildId": trace.build_id,
            "operationId": trace.operation_id,
            "verificationId": verification_id,
            "inputCount": rows.len(),
            "analyzed": analyzed,
            "preparationSqlCount": trace.sql_count,
            "preparationDriverCallCount": trace.driver_call_count,
            "preparation": trace.statements,
            "explainSqlCount": plans.len(),
            "explainDriverCallCount": explain_calls,
            "plans": plans,
        });
        if let Some(index) = trace.branch_index {
            sample["branchIndex"] = json!(index);
        }
        Ok(sample)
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

    #[test]
    fn sort_statistics_include_only_known_methods_and_measured_sizes() {
        let raw = json!({
            "Node Type": "Incremental Sort", "Sort Key": ["private"],
            "Full-sort Groups": {
                "Group Count": 3, "Sort Methods Used": ["quicksort","private"],
                "Sort Space Memory": {
                    "Average Sort Space Used": 25, "Peak Sort Space Used": 26, "extra": "private"
                }
            },
            "Plans": [
                {"Node Type":"Sort", "Sort Method":"external merge", "Sort Space Type":"Disk", "Sort Space Used":48},
                {"Node Type":"Sort", "Actual Loops":0}
            ]
        });
        let safe = node(&raw, &mut 3).unwrap();
        let group = &safe["Full-sort Groups"];
        assert_eq!(group["Sort Methods Used"], json!(["quicksort", "Other"]));
        assert_eq!(group["Sort Space Memory"]["Peak Sort Space Used"], 26);
        assert_eq!(safe["Plans"][0]["Sort Space Type"], "Disk");
        assert_eq!(safe["Plans"][0]["Sort Space Used"], 48);
        assert!(safe["Plans"][1].get("Sort Space Used").is_none());
        assert!(!safe.to_string().contains("private"));
        let invalid = json!({"Node Type":"Sort", "Sort Method":"quicksort", "Sort Space Type":"Memory", "Sort Space Used":"private"});
        assert_eq!(node(&invalid, &mut 1), Err(Error::Database));
    }
}
