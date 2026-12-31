//! 分组只返回实际出现的组。正数下界属于计数，不能用于普通 Int64 列或合计。
use super::{
    Contract, Field, Input, Kind, Output, Selection, Value, approved_output, contract, public_name,
    reject_conditional_keys,
};
use nowui_ir::{Aggregate, AggregateQuery, ApiPlan, Operation};

pub(super) fn count_and_sum(aggregate: &Aggregate) -> [Field<'_>; 2] {
    [
        Field {
            name: &aggregate.count_name,
            value: Value::Int64 {
                nullable: false,
                min: "1",
            },
        },
        Field {
            name: &aggregate.sum_name,
            value: Value::Int64 {
                nullable: false,
                min: "-9223372036854775808",
            },
        },
    ]
}

pub(in crate::candidate) fn totals<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    q: &'a AggregateQuery,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    if !q.extrema.is_empty() {
        return Err("当前不提供含分组极值的客户端候选".into());
    }
    if !scope.input.is_empty() {
        return Err("分组限量查询没有公开输入".into());
    }
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == op.module_id && m.name == q.model)
        .ok_or("找不到分组限量的来源模型")?;
    reject_conditional_keys(model)?;
    let source = crate::grouped::sum_source(model, &q.aggregate.sum).map_err(|e| e.message)?;
    if source.nullable {
        return Err("当前不提供含可空合计的客户端候选".into());
    }
    // read_plan 已核对外键及其目标主键。这里仅交付原行外键值，不读取关联表。
    let [count, sum] = count_and_sum(&q.aggregate);
    let fields = vec![
        Field {
            name: &q.key_name,
            value: Value::Uuid { nullable: false },
        },
        count,
        sum,
    ];
    if !public_name(&q.result) || q.result.len() > 63 {
        return Err("分组结果数组名无效".into());
    }
    approved_output(scope, |paths| {
        for column in &fields {
            let path = format!("{}.{}", q.result, column.name);
            if !public_name(column.name) || column.name.len() > 63 || !paths.remove(path.as_str()) {
                return Err(format!("分组输出路径 {path} 无效、重复或未经批准"));
            }
        }
        Ok(())
    })?;
    let output = Output::List {
        name: &q.result,
        max_items: q.limit,
        fields,
    };
    Ok(contract(op, Kind::Query, Input::None, output))
}
