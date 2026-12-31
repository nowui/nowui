//! 仅提取已批准的普通集合更新合同。实际授权和提交状态必须由执行端核实。
use super::{
    Contract, Field, Input, InputField, Kind, Output, Selection, contract, direct_fields,
    public_name, public_value, reject_conditional_keys,
};
use crate::{command, service};
use nowui_ir::{ApiPlan, Command, FieldKind, Model, Operation};
use std::collections::{HashMap, HashSet};

fn input<'a>(
    model: &'a Model,
    update: &'a Command,
    scope: &Selection,
) -> Result<Input<'a>, String> {
    if !public_name(&update.items)
        || !command::valid_batch(update.min_items, update.max_items)
        || !(1..=32).contains(&update.set.len())
    {
        return Err("集合更新的数组名、批量范围或赋值数量无效".into());
    }
    let mut paths: HashSet<_> = scope.input.iter().map(String::as_str).collect();
    if paths.len() != scope.input.len() {
        return Err("批准的命令输入路径重复".into());
    }
    let mut columns = HashSet::new();
    let mut currencies = HashMap::new();
    let mut sources = Vec::new();
    // 守卫都是必填项。普通命令的 set 逐项可省略，省略不触发创建默认值。
    let guards = [
        (&update.key, Some(FieldKind::PrimaryKey)),
        (&update.version, Some(FieldKind::Version)),
    ];
    for (mapping, guard) in guards
        .into_iter()
        .chain(update.set.iter().map(|m| (m, None)))
    {
        let name = mapping.input.as_str();
        let path = format!("{}.{name}", update.items);
        if !public_name(name) || !paths.remove(path.as_str()) {
            return Err(format!("命令输入 {path} 不安全、重复或未经批准"));
        }
        let field = model
            .fields
            .iter()
            .find(|f| f.name == mapping.field)
            .ok_or("找不到命令输入的原字段")?;
        if !columns.insert(&field.id) {
            return Err("命令的输入与原字段须一一对应".into());
        }
        if let Some(kind) = guard {
            if field.kind != kind || field.nullable || mapping.input_constraint.is_some() {
                return Err("命令须按原模型主键和旧版本逐项匹配".into());
            }
        } else {
            command::check_target(model, field, &mapping.span).map_err(|e| e.message)?;
            if matches!(
                field.kind,
                FieldKind::DateOnly
                    | FieldKind::TimeOnly
                    | FieldKind::LocalDateTime
                    | FieldKind::Instant
            ) {
                return Err(format!("输入 {path} 的日期时间类型尚未支持客户端更新"));
            }
            if field.kind == FieldKind::Currency {
                currencies.insert(field.id.as_str(), name);
            }
        }
        sources.push((mapping, field, guard.is_none()));
    }
    if !paths.is_empty() {
        return Err("批准范围含命令未声明的输入路径".into());
    }
    let mut fields = Vec::with_capacity(sources.len());
    for (mapping, column, optional) in sources {
        let name = &mapping.input;
        let value = public_value(column, &currencies, mapping.input_constraint.as_deref())
            .map_err(|reason| format!("输入 {}.{name} {reason}", update.items))?;
        fields.push(InputField {
            field: Field { name, value },
            optional,
        });
    }
    Ok(Input::BatchUpdate {
        name: &update.items,
        min_items: update.min_items,
        max_items: update.max_items,
        fields,
    })
}

pub(in crate::candidate) fn update<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    update: &'a Command,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    let provider = service::provider(
        &plan.assembly,
        &op.module_id,
        &op.span,
        &op.execute,
        &op.service_calls,
    )
    .map_err(|e| e.message)?;
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == provider && m.name == update.model)
        .ok_or("命令模型与实际提供方不符")?;
    reject_conditional_keys(model)?;
    let input = input(model, update, scope)?;
    // read_plan 已核对同批主键、读回次序、原列与容量。实际交付条数不能超过输入上限。
    let output = match &update.result {
        None if scope.output.is_empty() => Output::Void,
        None => return Err("只确认提交的命令不能批准输出字段".into()),
        Some(result) => Output::List {
            name: &result.name,
            max_items: update.max_items,
            fields: direct_fields(model, &result.projection, &result.name, scope)?,
        },
    };
    Ok(contract(
        op,
        Kind::Command {
            recovery: update.recovery,
        },
        input,
        output,
    ))
}
