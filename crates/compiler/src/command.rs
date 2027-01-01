use nowui_ir::{
    ApiPlan, Assignment, Command, Comparison, Delete, Field, FieldKind, Model, Operation,
    PredicateValue, ServiceCall, SourceSpan,
};
use std::collections::HashSet;

use crate::{Catalog, Result, error, field, input};

pub const MAX_BATCH_ITEMS: u32 = 100;

pub fn valid_batch(min: u32, max: u32) -> bool {
    min > 0 && min <= max && max <= MAX_BATCH_ITEMS
}

pub struct Batch<'a> {
    pub row: &'a input::Contract,
    pub min: u32,
    pub max: u32,
}

pub fn batch<'a>(
    catalog: &'a Catalog,
    op: &input::Operation,
    items: &str,
    span: &SourceSpan,
) -> Result<Batch<'a>> {
    let request = catalog.contract(op.request()?, "Request", &op.span)?;
    request_batch(catalog, request, items, span)
}

pub fn request_batch<'a>(
    catalog: &'a Catalog,
    request: &'a input::Contract,
    items: &str,
    span: &SourceSpan,
) -> Result<Batch<'a>> {
    let parameter = request.parameter(items, span)?;
    let array = parameter
        .array
        .as_ref()
        .ok_or_else(|| error(&parameter.span, "批量命令需要数组输入"))?;
    let max_items = array.max_items.unwrap_or(MAX_BATCH_ITEMS);
    if parameter.optional || request.fields.len() != 1 || !valid_batch(array.min_items, max_items) {
        return Err(error(
            &parameter.span,
            "只支持一个必填数组输入，项数须在 1 至 100 内",
        ));
    }
    let row = catalog.contract(&array.row, "Request", &parameter.span)?;
    Ok(Batch {
        row,
        min: array.min_items,
        max: max_items,
    })
}

fn guards<'a>(
    model: &Model,
    row: &'a input::Contract,
    conditions: &[Assignment],
    used: &mut HashSet<&'a String>,
    site: &SourceSpan,
) -> Result<(Assignment, Assignment)> {
    let mut key = None;
    let mut version = None;
    for guard in conditions {
        crate::constraint::check_key(guard)?;
        let column = field(model, &guard.field, &guard.span)?;
        let input = row.parameter(&guard.input, &guard.input_span)?;
        input.check_source(column, &model.name, false, &guard.input_span)?;
        used.insert(&input.name);
        match column.kind {
            FieldKind::PrimaryKey if key.is_none() => key = Some(guard.clone()),
            FieldKind::Version if version.is_none() => version = Some(guard.clone()),
            _ => {
                return Err(error(&guard.span, "行键与旧版本必须各核对一次").suggest(
                    "在 where 中分别比较当前行与输入项的主键和 version，用 && 连接两个条件。",
                ));
            }
        }
    }
    let key = key.ok_or_else(|| error(site, "缺少主键条件"))?;
    let version = version.ok_or_else(|| error(site, "缺少旧版本条件"))?;
    Ok((key, version))
}

pub fn write_model<'a>(plan: &'a ApiPlan, op: &Operation, name: &str) -> Result<&'a Model> {
    let locked =
        matches!(&op.action, nowui_ir::Action::Delete(deletion) if deletion.lock.is_some());
    if !locked && (!op.service_calls.is_empty() || op.span.file != op.execute.file) {
        return Err(error(&op.execute, "删除与互斥更新只支持根操作直接执行"));
    }
    plan.models
        .iter()
        .find(|m| m.module_id == op.provider_id() && m.name == name)
        .ok_or_else(|| error(&op.span, "执行删除或互斥更新时须使用本模块的模型"))
}

/// 重读计划和提取候选都按实际字段识别守卫，允许原输入使用别名。
pub fn guard_fields<'a>(
    model: &'a Model,
    key: &Assignment,
    version: &Assignment,
) -> Result<[&'a Field; 2]> {
    let check = |item: &Assignment, role| {
        crate::constraint::check_key(item)?;
        let column = field(model, &item.field, &item.span)?;
        if column.kind != role || column.nullable || item.input.is_empty() {
            return Err(error(&item.span, "集合写入必须按原模型主键和旧版本匹配"));
        }
        Ok(column)
    };
    if key.input == version.input {
        return Err(error(&version.input_span, "主键和旧版本不能共用一个输入"));
    }
    Ok([
        check(key, FieldKind::PrimaryKey)?,
        check(version, FieldKind::Version)?,
    ])
}

pub fn delete(
    catalog: &Catalog,
    op: &input::Operation,
    deletion: &input::Delete,
) -> Result<Delete> {
    let model = catalog.model(&deletion.model, &deletion.span)?;
    let input = batch(catalog, op, &deletion.items, &deletion.span)?;
    let mut used = HashSet::new();
    let (key, version) = guards(model, input.row, &deletion.guards, &mut used, &op.execute)?;
    let lock = if let Some(call) = &deletion.lock {
        let parameter = input.row.parameter(&call.input, &call.input_span)?;
        used.insert(&parameter.name);
        Some(crate::delete_lock::compile(
            catalog,
            model,
            parameter,
            &deletion.items,
            call,
        )?)
    } else {
        None
    };
    let delete = Delete {
        model: model.name.clone(),
        items: deletion.items.clone(),
        min_items: input.min,
        max_items: input.max,
        key,
        version,
        lock,
        span: deletion.span.clone(),
    };
    if let Some(lock) = delete.lock.as_deref() {
        crate::delete_lock::check(model, &delete, lock)?;
    }
    input.row.check_used(&used)?;
    Ok(delete)
}

// 源码编译和候选提取共用赋值范围。只检查当前列涉及的币种关系。
pub(crate) fn check_target(
    model: &Model,
    target: &nowui_ir::Field,
    span: &SourceSpan,
) -> Result<()> {
    if target.kind.is_system()
        || matches!(target.kind, FieldKind::PrimaryKey | FieldKind::Reference)
    {
        return Err(error(
            span,
            "当前集合更新禁止写入主键、版本、系统时间或外键",
        ));
    }
    if !matches!(target.kind, FieldKind::Decimal | FieldKind::Currency) {
        return Ok(());
    }
    for amount in model.fields.iter().filter(|f| f.nullable) {
        let Some(currency) = amount.decimal.as_ref().and_then(|s| s.currency.as_ref()) else {
            continue;
        };
        if target.id == amount.id {
            return Err(error(span, "集合更新暂不支持写入绑定币种的可空金额"));
        }
        if target.id == currency.field_id {
            return Err(error(
                span,
                format!(
                    "币种 {} 关联可空金额 {}，当前不能更新该币种",
                    target.name, amount.name
                ),
            ));
        }
    }
    Ok(())
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    command: &input::Command,
) -> Result<Command> {
    let input = batch(catalog, op, &command.items, &command.span)?;
    let compiled = update(catalog, command, input, &op.execute, true)?;
    if compiled.precondition.is_some() {
        let model = catalog.model(&compiled.model, &compiled.span)?;
        check_precondition(model, &compiled, &op.span, &op.execute, &op.service_calls)?;
    }
    Ok(compiled)
}

/// 状态来自修改前的同一行，不是额外的输入或赋值。
fn check_precondition(
    model: &Model,
    command: &Command,
    declaration: &SourceSpan,
    execute: &SourceSpan,
    calls: &[ServiceCall],
) -> Result<()> {
    let Some(state) = command.precondition.as_deref() else {
        return Ok(());
    };
    if !calls.is_empty() || command.recovery.is_some() || command.result.is_some() {
        return Err(error(
            &state.span,
            "前置状态仅支持无回执、无结果的根命令直接更新",
        ));
    }
    let column = crate::predicate::direct(model, &state.field)?;
    if column.kind != FieldKind::Boolean || column.nullable {
        return Err(error(&state.field.span, "前置状态须使用本行非空布尔字段"));
    }
    if state.comparison != Comparison::Equal || !matches!(state.value, PredicateValue::Boolean(_)) {
        return Err(error(
            &state.span,
            "前置状态须与 true 或 false 字面量严格相等",
        ));
    }
    if let Some(span) = command.invalid_precondition_span(declaration, execute) {
        return Err(error(
            span,
            "前置状态、主键与旧版本须分别定位在本次赋值之后、执行之前",
        ));
    }
    Ok(())
}

/// 重读时，原项和赋值列属于执行更新的模块。入口可能来自另一个模块。
pub fn check_plan(plan: &ApiPlan, op: &Operation, command: &Command) -> Result<()> {
    if crate::assembly::selected_group(&plan.assembly, op).is_none() {
        return Err(error(&op.span, "集合更新须来自已选根操作"));
    }
    let provider = crate::service::provider(
        &plan.assembly,
        &op.module_id,
        &op.span,
        &op.execute,
        &op.service_calls,
    )?;
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == provider && m.name == command.model)
        .ok_or_else(|| error(&op.execute, "命令模型与实际提供方不符"))?;
    if !op.service_calls.is_empty() && (command.recovery.is_some() || command.result.is_some()) {
        return Err(error(&op.execute, "转调更新只支持无回执、无结果的命令"));
    }
    if command.items.is_empty() || !valid_batch(command.min_items, command.max_items) {
        return Err(error(
            &command.span,
            "集合更新须使用具名数组，项数须在 1 至 100 内",
        ));
    }
    if !(1..=32).contains(&command.set.len()) {
        return Err(error(
            &op.execute,
            "当前执行目标的 set 需要 1 至 32 个可写列",
        ));
    }
    guard_fields(model, &command.key, &command.version)?;
    let mut inputs = HashSet::from([&command.key.input, &command.version.input]);
    let mut columns = HashSet::new();
    for assignment in &command.set {
        let column = field(model, &assignment.field, &assignment.span)?;
        check_target(model, column, &assignment.span)?;
        if assignment.input.is_empty()
            || !columns.insert(&column.id)
            || !inputs.insert(&assignment.input)
        {
            return Err(error(&assignment.span, "写入列和输入须一一对应"));
        }
    }
    check_precondition(model, command, &op.span, &op.execute, &op.service_calls)
}

pub fn update(
    catalog: &Catalog,
    command: &input::Command,
    input: Batch<'_>,
    execute: &SourceSpan,
    optional: bool,
) -> Result<Command> {
    let model = catalog.model(&command.model, &command.span)?;
    let row = input.row;
    let mut used = HashSet::new();
    let (key, version) = guards(model, row, &command.guards, &mut used, execute)?;
    if !(1..=32).contains(&command.set.len()) {
        return Err(error(execute, "当前执行目标的 set 需要 1 至 32 个可写列"));
    }
    let mut columns = HashSet::new();
    let mut protected_inputs = Vec::new();
    let mut set = command.set.clone();
    for assignment in &mut set {
        let column = field(model, &assignment.field, &assignment.span)?;
        check_target(model, column, &assignment.span)?;
        let input = row.parameter(&assignment.input, &assignment.input_span)?;
        if !optional && input.optional {
            return Err(error(
                &input.span,
                "互斥分支的赋值字段必须提供，可空字段允许传 null",
            ));
        }
        assignment.input_constraint =
            input.check_source(column, &model.name, optional, &assignment.input_span)?;
        if column.sensitive.is_some() {
            let source = input
                .source
                .as_ref()
                .ok_or_else(|| error(&input.span, "需要受保护的原列"))?;
            protected_inputs.push(nowui_ir::ProtectedInput {
                field_id: column.id.clone(),
                input: input.name.clone(),
                span: input.span.clone(),
                source_span: source.span.clone(),
            });
        }
        if !columns.insert(&column.id) || !used.insert(&input.name) {
            return Err(error(&assignment.span, "写入列和输入须一一对应"));
        }
    }
    row.check_used(&used)?;
    let mut compiled = Command {
        model: model.name.clone(),
        items: command.items.clone(),
        min_items: input.min,
        max_items: input.max,
        set,
        protected_inputs,
        key,
        version,
        precondition: command.precondition.clone(),
        recovery: command.recovery,
        result: None,
        span: command.span.clone(),
    };
    if let Some(read) = &command.result {
        if !optional {
            return Err(error(&read.output.return_span, "互斥分支不能交付更新结果"));
        }
        let result = crate::command_result::updated(catalog, model, &compiled, execute, read)?;
        compiled.result = Some(Box::new(result));
    }
    Ok(compiled)
}
