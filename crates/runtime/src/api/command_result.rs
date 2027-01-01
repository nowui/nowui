//! 在提交前核对本次写入的实际返回值。原项键只用于核对，不能代替数据库返回值。
use nowui_ir::CommandResult;
use serde_json::{Map, Value};
use uuid::Uuid;

use super::{Error, Result, ResultCheck, Trace, output};

struct Returned {
    index: usize,
    key: Uuid,
    version: i64,
}

pub(super) struct Pending<'a> {
    spec: &'a CommandResult,
    keys: Vec<Uuid>,
    count: usize,
    rows: Vec<Returned>,
}

impl<'a> Pending<'a> {
    pub fn new(spec: &'a CommandResult, keys: Vec<Uuid>, count: usize) -> Self {
        Self {
            spec,
            rows: Vec::with_capacity(keys.len()),
            keys,
            count,
        }
    }

    // 只有 RETURNING 的键、版本和实际写入列全部核实后才收集。
    pub fn record(&mut self, index: usize, key: Uuid, version: i64) {
        self.rows.push(Returned {
            index,
            key,
            version,
        });
    }

    pub fn check(mut self, trace: &mut Trace) -> Result<(Vec<u8>, usize)> {
        self.checked(trace)
    }

    // 核实全部父子回读后，仅保留父项的原下标与实际返回键。
    #[cfg(feature = "security-openssl")]
    pub(super) fn created(mut self, trace: &mut Trace) -> Result<(Vec<u8>, Value)> {
        if self.spec.order_by.is_some() {
            return Err(Error::Plan);
        }
        let (response, count) = self.checked(trace)?;
        let keys = self.rows[..count]
            .iter()
            .map(|r| serde_json::json!([r.index, r.key.to_string()]))
            .collect();
        Ok((response, Value::Array(keys)))
    }

    fn checked(&mut self, trace: &mut Trace) -> Result<(Vec<u8>, usize)> {
        let encoded = self.encode();
        trace.result_check = Some(if encoded.is_ok() {
            ResultCheck::Passed
        } else {
            ResultCheck::Failed
        });
        encoded
    }

    fn encode(&mut self) -> Result<(Vec<u8>, usize)> {
        let spec = self.spec;
        if self.count > spec.max_items as usize {
            return Err(Error::Limit);
        }
        // 装入计划时已限定为原主键和更新后的版本。按来源取值，允许调整别名与声明顺序。
        let (key, version) = match (&spec.order_by, spec.projection.as_slice()) {
            (None, [key]) => (key, None),
            (Some(order), [key, version]) if key.field.field == order.field.field => {
                (key, Some(version))
            }
            (Some(order), [version, key]) if key.field.field == order.field.field => {
                (key, Some(version))
            }
            _ => return Err(Error::Plan),
        };
        let rows = checked_rows(&self.keys, &mut self.rows, self.count, version.is_some())?;
        let mut list = Vec::with_capacity(rows.len());
        for row in rows {
            let mut fields = Map::new();
            fields.insert(key.name.clone(), Value::String(row.key.to_string()));
            if let Some(column) = version {
                fields.insert(column.name.clone(), Value::String(row.version.to_string()));
            }
            list.push(Value::Object(fields));
        }
        let count = list.len();
        let mut response = Map::new();
        response.insert(spec.name.clone(), Value::Array(list));
        Ok((output::encode(&Value::Object(response))?, count))
    }
}

fn checked_rows<'a>(
    keys: &[Uuid],
    rows: &'a mut [Returned],
    count: usize,
    update: bool,
) -> Result<&'a [Returned]> {
    // 各组执行顺序和组内 RETURNING 顺序都不能代表输入顺序。
    rows.sort_unstable_by_key(|row| row.index);
    if count == 0
        || rows.len() != keys.len()
        || rows
            .iter()
            .enumerate()
            .any(|(i, row)| row.index != i || row.key != keys[i] || row.version < 1)
    {
        return Err(Error::Database);
    }
    if update {
        if count != rows.len() {
            return Err(Error::Database);
        }
        rows.sort_unstable_by_key(|row| row.key);
        if rows.windows(2).any(|pair| pair[0].key >= pair[1].key) {
            return Err(Error::Database);
        }
    }
    // 创建时原父项排在全部子项之前。子项也必须核实，但不得投影到父项数组。
    rows.get(..count).ok_or(Error::Database)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returning_order_does_not_decide_ownership_or_delivery_order() {
        let keys = [Uuid::from_u128(3), Uuid::from_u128(1), Uuid::from_u128(2)];
        let mut rows = [1, 2, 0].map(|index| Returned {
            index,
            key: keys[index],
            version: index as i64 + 1,
        });
        let parents = checked_rows(&keys, &mut rows, 2, false).unwrap();
        assert_eq!(parents.len(), 2);
        assert_eq!(parents[0].key, keys[0]);
        let updated = checked_rows(&keys, &mut rows, 3, true).unwrap();
        assert_eq!(
            updated.iter().map(|r| r.version).collect::<Vec<_>>(),
            [2, 3, 1]
        );
        let mut wrong = keys;
        wrong.swap(0, 1);
        assert!(checked_rows(&wrong, &mut rows, 2, false).is_err());
        assert!(checked_rows(&keys, &mut rows[..2], 2, false).is_err());
    }

    #[test]
    #[ignore = "仅在获准的新建验收空间中运行，独立比对执行前后的完整快照"]
    fn swapped_parent_keys_roll_back_after_all_writes() {
        use crate::api::{Api, Database, Grant, Outcome, create, input};
        use nowui_ir::{Action, ApiPlan};
        use std::io::IsTerminal;

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Case {
            database: Database,
            build_id: String,
            plan: ApiPlan,
            grant: Grant,
            input: Box<serde_json::value::RawValue>,
        }

        let stdin = std::io::stdin();
        assert!(!stdin.is_terminal());
        let Ok(mut case) = serde_json::from_reader::<_, Case>(stdin.lock()) else {
            panic!("需要通过专用管道传入隔离样本");
        };
        case.plan.verify_build_id().unwrap();
        assert_eq!(case.plan.build_id, case.build_id);
        let api = Api::new(case.plan, case.database, Vec::new(), None).unwrap();
        let op = api
            .plan
            .operations
            .iter()
            .find(|o| o.id == case.grant.operation_id)
            .unwrap();
        let Action::Create(command) = &op.action else {
            panic!("需要父子创建操作")
        };
        let mut trace = Trace::start(&case.build_id, &op.id);
        let request = input::split(&op.action, case.input.get(), &mut trace).unwrap();
        let mut batch =
            create::prepare(&api.plan, command, &case.grant, &request.rows, &mut trace).unwrap();
        // 不更改 SQL、绑定、命中核对和结果声明。仅交换待核对的父项归属。
        let pending = batch.result.as_mut().unwrap();
        assert!(pending.count >= 2 && pending.count < pending.keys.len());
        pending.keys.swap(0, 1);

        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let report = api.refresh().await.unwrap();
                eprintln!("{}", serde_json::to_string(&report).unwrap());
                let admission = api.authorize(op, &mut trace).await.unwrap();
                let result = api.write(batch, &admission, &mut trace).await;
                eprintln!("{}", serde_json::to_string(&trace).unwrap());
                assert!(matches!(result, Err(Error::Database)));
            });
        let mut matched: Vec<_> = trace
            .statements
            .iter()
            .flat_map(|s| s.matched_indexes.iter().copied())
            .collect();
        matched.sort_unstable();
        assert!(matched.into_iter().eq(0..trace.input_count.unwrap()));
        assert_eq!(trace.result_check, Some(ResultCheck::Failed));
        assert!(trace.outcome == Outcome::RolledBack);
        assert_eq!(trace.protection_check_count, 0);
        assert_eq!(trace.result_count, None);
    }
}
