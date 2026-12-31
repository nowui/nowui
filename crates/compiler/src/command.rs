use nowui_ir::{Assignment, Command, Delete, FieldKind, Model, SourceSpan};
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
    if request.fields.len() != 1 || !valid_batch(array.min_items, max_items) {
        return Err(error(
            &parameter.span,
            "只支持一个数组输入，项数须在 1 至 100 内",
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

pub fn delete(
    catalog: &Catalog,
    op: &input::Operation,
    deletion: &input::Delete,
) -> Result<Delete> {
    let model = catalog.model(&deletion.model, &deletion.span)?;
    let input = batch(catalog, op, &deletion.items, &deletion.span)?;
    let mut used = HashSet::new();
    let (key, version) = guards(model, input.row, &deletion.guards, &mut used, &op.execute)?;
    input.row.check_used(&used)?;
    Ok(Delete {
        model: model.name.clone(),
        items: deletion.items.clone(),
        min_items: input.min,
        max_items: input.max,
        key,
        version,
        span: deletion.span.clone(),
    })
}

// 只检查当前赋值涉及的币种关系。另一个币种下的可空金额不会阻止本列更新。
fn check_nullable_amount(model: &Model, target: &nowui_ir::Field, span: &SourceSpan) -> Result<()> {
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
    update(catalog, command, input, &op.execute, true)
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
    let mut set = command.set.clone();
    for assignment in &mut set {
        let column = field(model, &assignment.field, &assignment.span)?;
        if column.kind.is_system()
            || matches!(column.kind, FieldKind::PrimaryKey | FieldKind::Reference)
        {
            return Err(error(
                &assignment.span,
                "当前集合更新禁止写入主键、版本、系统时间或外键",
            ));
        }
        let input = row.parameter(&assignment.input, &assignment.input_span)?;
        if !optional && input.optional {
            return Err(error(
                &input.span,
                "互斥分支的赋值字段必须提供，可空字段允许传 null",
            ));
        }
        assignment.input_constraint =
            input.check_source(column, &model.name, optional, &assignment.input_span)?;
        check_nullable_amount(model, column, &assignment.span)?;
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
        key,
        version,
        recovery: command.recovery,
        result: None,
        span: command.span.clone(),
    };
    if let Some(read) = &command.result {
        if !optional || compiled.recovery.is_some() {
            return Err(error(
                &read.output.return_span,
                "当前只有无回执的直接更新可以交付结果",
            ));
        }
        let result = crate::command_result::updated(catalog, model, &compiled, read)?;
        compiled.result = Some(Box::new(result));
    }
    Ok(compiled)
}
