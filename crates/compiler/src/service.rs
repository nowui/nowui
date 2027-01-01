//! 授权和事务始终归属根操作。调用链只确定核对合同时使用哪个模块的声明。
use crate::{Result, error, input, model};
use nowui_ir::{Assembly, ServiceCall, SourceSpan};
use std::collections::{HashMap, HashSet};

fn check_action(op: &input::Operation, first: &ServiceCall) -> Result<()> {
    match &op.action {
        input::Action::BoundedQuery(query)
            if matches!(query.bound, input::ReadBound::KeySet { .. }) => {}
        input::Action::Command(command)
            if command.recovery.is_none() && command.result.is_none() => {}
        input::Action::Delete(delete)
            if delete.lock.is_some() && op.service_calls.len() == 1 && first.lock.is_some() => {}
        _ => {
            return Err(error(
                &first.call,
                "当前服务仅支持按主键集合读取、无结果且无回执的集合更新或一跳带锁删除",
            ));
        }
    }
    Ok(())
}

pub fn provider<'a>(
    assembly: &Assembly,
    root: &'a str,
    declaration: &SourceSpan,
    execute: &SourceSpan,
    calls: &'a [ServiceCall],
) -> Result<&'a str> {
    let Some(first) = calls.first() else {
        return Ok(root);
    };
    let module = assembly
        .modules
        .iter()
        .find(|module| module.id == first.module_id)
        .ok_or_else(|| error(&first.call, "找不到服务提供方模块"))?;
    let direct = assembly.imports.iter().any(|site| {
        !site.reexport
            && site.consumer_id == root
            && site.provider_id == module.id
            && site
                .specifier
                .strip_prefix(&module.name)
                .is_some_and(|path| path.starts_with('/'))
            && site.span.file == first.call.file
    });
    if !direct || first.module_id == root {
        return Err(error(
            &first.call,
            "必须从提供方的公开 API 子路径直接导入跨包服务",
        ));
    }
    if !first.service_id.as_deref().is_some_and(nowui_ir::uuid_v4) {
        return Err(error(&first.declaration, "公开服务缺少有效永久身份"));
    }
    let mut caller = &declaration.file;
    for (index, hop) in calls.iter().enumerate() {
        if index >= 32
            || calls[..index]
                .iter()
                .any(|prev| prev.declaration == hop.declaration)
        {
            return Err(error(&hop.call, "不支持递归或超过 32 层的转调"));
        }
        if hop.module_id != first.module_id || (index != 0 && hop.service_id.is_some()) {
            return Err(error(&hop.call, "仅支持提供方内部的私有转调"));
        }
        if &hop.call.file != caller
            || hop.argument.file != hop.call.file
            || hop.argument.start < hop.call.start
            || hop.argument.end > hop.call.end
            || hop.parameter.file != hop.declaration.file
        {
            return Err(error(&hop.call, "调用、实参或形参的来源不一致"));
        }
        caller = &hop.declaration.file;
    }
    if caller != &execute.file {
        return Err(error(execute, "执行终点不在最后一个被调函数的文件中"));
    }
    Ok(&first.module_id)
}

pub fn check(input: &input::Input, ids: &mut HashSet<String>) -> Result<()> {
    let mut declarations: HashMap<&str, (&str, &str, &SourceSpan)> = HashMap::new();
    for module in &input.modules {
        for op in &module.operations {
            let Some(first) = op.service_calls.first() else {
                continue;
            };
            check_action(op, first)?;
            provider(
                &input.assembly,
                &module.module_id,
                &op.span,
                &op.execute,
                &op.service_calls,
            )?;
            let id = first
                .service_id
                .as_deref()
                .ok_or_else(|| error(&first.declaration, "公开服务缺少永久身份"))?;
            // 多个根操作可以复用同一声明，复制声明则必须分配新身份。
            let declaration = (
                first.module_id.as_str(),
                first.name.as_str(),
                &first.declaration,
            );
            if declarations.get(id) != Some(&declaration) {
                model::register(ids, id, &first.declaration)?;
                declarations.insert(id, declaration);
            }
        }
    }
    Ok(())
}
