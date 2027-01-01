//! 命令只交付能逐项对应到本次写入的结果。读回权限仍由执行器独立核对。
use crate::{
    Catalog, Result, bounded, command::MAX_BATCH_ITEMS, error, field, input, query, valid_name,
};
use nowui_ir::{
    Action, ApiPlan, Command, CommandResult, Direction, FieldKind, Insert, Model, ReadBackSites,
    SourceSpan,
};
use std::collections::{HashMap, HashSet};

fn compile(
    catalog: &Catalog,
    model: &Model,
    output: &input::CommandOutput,
    required: u32,
    read: Option<&input::ReadBack>,
) -> Result<CommandResult> {
    let list = bounded::result_field(catalog, &output.response, &output.name, &output.return_span)?;
    let array = list
        .array
        .as_ref()
        .ok_or_else(|| error(&list.span, "命令结果须声明具名行的数组"))?;
    let selected = read.map_or(&array.row, |r| &r.selected);
    let max_items = bounded::list_capacity(list, selected, required)?;
    let row = catalog.contract(selected, "Response", &list.span)?;
    Ok(CommandResult {
        name: list.name.clone(),
        span: list.span.clone(),
        return_span: output.return_span.clone(),
        max_items,
        projection: query::projection(catalog, model, row, &list.name)?,
        order_by: read.map(|r| r.order_by.clone()),
        read_back: read.map(|r| ReadBackSites {
            input_key_span: r.input_key_span.clone(),
            key_span: r.key.span.clone(),
            execute: r.execute.clone(),
        }),
    })
}

pub fn created(
    catalog: &Catalog,
    model: &Model,
    parent: &Insert,
    output: &input::CommandOutput,
) -> Result<CommandResult> {
    let result = compile(catalog, model, output, parent.max_items, None)?;
    check_created(model, parent, &result)?;
    Ok(result)
}

pub fn updated(
    catalog: &Catalog,
    model: &Model,
    command: &Command,
    execute: &SourceSpan,
    read: &input::ReadBack,
) -> Result<CommandResult> {
    if read.input_key != command.key.input {
        return Err(error(
            &read.input_key_span,
            "请从每个原输入项收集本次匹配的主键",
        ));
    }
    if read.key.model != model.name || read.key.via.is_some() || read.key.field != command.key.field
    {
        return Err(error(&read.key.span, "回读只能按刚更新的同一模型主键筛选"));
    }
    let result = compile(catalog, model, &read.output, command.max_items, Some(read))?;
    check_updated(model, command, execute, &result)?;
    Ok(result)
}

/// 重读已保存的结果时也要按真实操作核对。内容摘要不能证明选择了正确的字段。
pub fn check_plan(plan: &ApiPlan) -> Result<()> {
    let models: HashMap<_, _> = plan
        .models
        .iter()
        .map(|m| ((&m.module_id, &m.name), m))
        .collect();
    for op in &plan.operations {
        let table = |name: &String| {
            models
                .get(&(&op.module_id, name))
                .copied()
                .filter(|_| op.service_calls.is_empty())
                .ok_or_else(|| error(&op.span, "结果只支持根命令直接写入本模块的模型"))
        };
        match &op.action {
            Action::Create(c) => {
                let parent = table(&c.parent.model)?;
                crate::create::check(c, parent, table(&c.child.model)?)?;
                check_created(parent, &c.parent, &c.result)?;
            }
            Action::Command(c) => {
                if let Some(result) = &c.result {
                    check_updated(table(&c.model)?, c, &op.execute, result)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn check_created(model: &Model, parent: &Insert, result: &CommandResult) -> Result<()> {
    if result.order_by.is_some() || result.read_back.is_some() {
        return Err(error(&result.span, "创建按原父项交付，不能追加读回或排序"));
    }
    check_array(model, result, parent.max_items, &parent.key, None)
}

fn check_updated(
    model: &Model,
    command: &Command,
    execute: &SourceSpan,
    result: &CommandResult,
) -> Result<()> {
    if command.recovery.is_some() {
        return Err(error(&result.span, "当前带结果的更新不支持回执"));
    }
    let (Some(order), Some(read)) = (&result.order_by, &result.read_back) else {
        return Err(error(&result.span, "更新须同时保留主键升序和读回位置"));
    };
    let steps = [
        execute,
        &read.input_key_span,
        &read.key_span,
        &order.span,
        &order.field.span,
        &read.execute,
        &result.return_span,
    ];
    if steps
        .iter()
        .any(|s| s.file != execute.file || s.start >= s.end)
        || steps.windows(2).any(|pair| pair[0].end > pair[1].start)
    {
        return Err(error(
            &result.return_span,
            "命令须能依次定位更新、收集键、筛选、排序、读取和返回",
        ));
    }
    let source = &order.field;
    if source.model != model.name || source.via.is_some() || source.field != command.key.field {
        return Err(error(&source.span, "更新结果须按本次更新的主键排序"));
    }
    if order.direction != Direction::Asc {
        return Err(error(&order.span, "更新结果须按主键升序排列"));
    }
    check_array(
        model,
        result,
        command.max_items,
        &command.key.field,
        Some(&command.version.field),
    )
}

/// 创建的 key 对象只有原名主键。更新的具名行可以改用公开别名，必须有主键和新版本。
fn check_array(
    model: &Model,
    result: &CommandResult,
    required: u32,
    key: &str,
    version: Option<&str>,
) -> Result<()> {
    if !valid_name(&result.name) {
        return Err(error(&result.span, "结果数组名须为 1 至 63 字节"));
    }
    if required == 0 || !(required..=MAX_BATCH_ITEMS).contains(&result.max_items) {
        return Err(error(
            &result.span,
            "结果数组容量须覆盖全部原项且不超过 100 项",
        ));
    }
    let mut has_key = false;
    let mut has_version = false;
    let mut names = HashSet::new();
    for output in &result.projection {
        if !valid_name(&output.name) || !names.insert(&output.name) {
            return Err(error(&output.span, "结果字段名须为 1 至 63 字节且不能重复"));
        }
        let source = &output.field;
        if source.model != model.name || source.via.is_some() {
            return Err(error(
                &source.span,
                "命令结果只允许直接读取本次写入模型的原字段",
            ));
        }
        let column = field(model, &source.field, &source.span)?;
        if column.nullable {
            return Err(error(&source.span, "交付的主键和版本必须非空"));
        }
        match column.kind {
            FieldKind::PrimaryKey if !has_key && column.name == key => {
                if version.is_none() && output.name != key {
                    return Err(error(&output.span, "直接返回生成键时须保留原主键名"));
                }
                has_key = true;
            }
            FieldKind::Version if !has_version && version == Some(&column.name) => {
                has_version = true
            }
            _ => {
                return Err(error(
                    &source.span,
                    "只能投影一次原主键，更新还须投影一次原版本字段",
                ));
            }
        }
    }
    if !has_key || has_version != version.is_some() {
        return Err(error(
            &result.span,
            "创建须返回生成主键，更新须同时返回原主键和新版本",
        ));
    }
    Ok(())
}
