//! 授权和事务始终归属根操作。调用链只确定核对合同时使用哪个模块的声明。
use crate::{Result, error, input, model};
use nowui_ir::{ServiceCall, SourceSpan};
use std::collections::{HashMap, HashSet};

fn check_chain(op: &input::Operation, first: &ServiceCall) -> Result<()> {
    match &op.action {
        input::Action::BoundedQuery(query)
            if matches!(query.bound, input::ReadBound::KeySet { .. }) => {}
        input::Action::Command(command)
            if command.recovery.is_none() && command.result.is_none() => {}
        _ => {
            return Err(error(
                &first.call,
                "当前服务仅支持按主键集合读取或执行一次无结果、无回执的集合更新",
            ));
        }
    }
    let mut caller = &op.span.file;
    for (index, hop) in op.service_calls.iter().enumerate() {
        if index >= 32
            || op.service_calls[..index]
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
    if caller != &op.execute.file {
        return Err(error(&op.execute, "执行终点不在最后一个被调函数的文件中"));
    }
    Ok(())
}

pub fn check(input: &input::Input, ids: &mut HashSet<String>) -> Result<()> {
    let mut declarations: HashMap<&str, (&str, &str, &SourceSpan)> = HashMap::new();
    for module in &input.modules {
        for op in &module.operations {
            let Some(first) = op.service_calls.first() else {
                continue;
            };
            check_chain(op, first)?;
            let direct = input.assembly.imports.iter().any(|site| {
                !site.reexport
                    && site.consumer_id == module.module_id
                    && site.provider_id == first.module_id
                    && site.span.file == first.call.file
            });
            if !direct || first.module_id == module.module_id {
                return Err(error(&first.call, "必须直接导入公开的跨包服务"));
            }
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
