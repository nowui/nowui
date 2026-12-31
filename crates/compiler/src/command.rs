use nowui_ir::{Command, FieldKind};
use std::collections::HashSet;

use crate::{Catalog, Result, error, field, input};

const MAX_BATCH_ITEMS: u32 = 100;

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    command: &input::Command,
) -> Result<Command> {
    let model = catalog.model(&command.model, &command.span)?;
    let request = catalog.contract(op.request()?, "Request", &op.span)?;
    let parameter = request.parameter(&command.items, &command.span)?;
    let array = parameter
        .array
        .as_ref()
        .ok_or_else(|| error(&parameter.span, "集合更新需要数组输入"))?;
    let max_items = array.max_items.unwrap_or(MAX_BATCH_ITEMS);
    if request.fields.len() != 1
        || array.min_items == 0
        || array.min_items > max_items
        || max_items > MAX_BATCH_ITEMS
    {
        return Err(error(
            &parameter.span,
            "只支持一个数组输入，项数须在 1 至 100 内",
        ));
    }
    let row = catalog.contract(&array.row, "Request", &parameter.span)?;
    let mut used = HashSet::new();
    let mut key = None;
    let mut version = None;
    for guard in &command.guards {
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
    let key = key.ok_or_else(|| error(&op.execute, "缺少主键条件"))?;
    let version = version.ok_or_else(|| error(&op.execute, "缺少旧版本条件"))?;
    if !(1..=32).contains(&command.set.len()) {
        return Err(error(
            &op.execute,
            "当前执行目标的 set 需要 1 至 32 个可写列",
        ));
    }
    let mut columns = HashSet::new();
    for assignment in &command.set {
        let column = field(model, &assignment.field, &assignment.span)?;
        if matches!(
            column.kind,
            FieldKind::PrimaryKey | FieldKind::Version | FieldKind::Reference
        ) {
            return Err(error(
                &assignment.span,
                "当前集合更新禁止写入主键、系统版本或外键",
            ));
        }
        let input = row.parameter(&assignment.input, &assignment.input_span)?;
        input.check_source(column, &model.name, true, &assignment.input_span)?;
        if !columns.insert(&column.id) || !used.insert(&input.name) {
            return Err(error(&assignment.span, "写入列和输入须一一对应"));
        }
    }
    row.check_used(&used)?;
    Ok(Command {
        model: model.name.clone(),
        items: parameter.name.clone(),
        min_items: array.min_items,
        max_items,
        set: command.set.clone(),
        key,
        version,
        recovery: command.recovery,
        span: command.span.clone(),
    })
}
