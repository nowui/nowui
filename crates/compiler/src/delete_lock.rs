//! 请求中的外键只是候选锁键。实际删除行的归属和锁覆盖由执行端核实。
use crate::{
    Catalog, Result, assembly, command, error, field, grouped, input, model, predicate, valid_name,
};
use nowui_ir::{Action, ApiPlan, Delete, DeleteLock, FieldKind, FieldRef, Model, SourceSpan};
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub fn check_key(parent: &Model, key: &FieldRef) -> Result<()> {
    let column = predicate::direct(parent, key)?;
    if column.kind != FieldKind::PrimaryKey || column.nullable {
        return Err(error(&key.span, "参数锁须直接引用目标模型的非空主键"));
    }
    Ok(())
}

pub fn compile(
    catalog: &Catalog,
    model: &Model,
    parameter: &input::Parameter,
    items: &str,
    call: &input::LockCall,
) -> Result<Box<DeleteLock>> {
    let definition = catalog
        .locks
        .get(call.id.as_str())
        .ok_or_else(|| error(&call.call_span, "找不到本模块中的参数锁声明"))?;
    if call.key_name != definition.key_name {
        return Err(error(&call.call_span, "映射的键名须与锁声明一致"));
    }
    if call.items != items {
        return Err(error(
            &call.items_span,
            "锁映射须直接使用本次删除的同一输入数组",
        ));
    }
    let source = parameter
        .source
        .as_ref()
        .ok_or_else(|| error(&parameter.span, "锁键输入须直接复用本表的非空外键"))?;
    if parameter.optional || parameter.constraint.is_some() {
        return Err(error(&parameter.span, "锁键输入须必填并直接使用原外键"));
    }
    let column = field(model, &call.input, &source.span)?;
    parameter.check_source(column, &model.name, false, &source.span)?;
    Ok(Box::new(DeleteLock {
        id: definition.id.clone(),
        name: definition.name.clone(),
        slot: call.slot.clone(),
        mode: call.mode,
        key_name: definition.key_name.clone(),
        key: definition.key.clone(),
        foreign_key: grouped::column(model, source)?,
        input: call.input.clone(),
        declaration_span: definition.declaration_span.clone(),
        call_span: call.call_span.clone(),
        items_span: call.items_span.clone(),
        input_span: call.input_span.clone(),
        locked_span: call.locked_span.clone(),
    }))
}

pub fn check(
    model: &Model,
    deletion: &Delete,
    lock: &DeleteLock,
    declaration: &SourceSpan,
    execute: &SourceSpan,
) -> Result<()> {
    if let Some(span) = deletion.invalid_lock_span(declaration, execute) {
        return Err(error(span, "参数锁声明、映射与根删除的源码位置不一致"));
    }
    if !valid_name(&lock.name) || !valid_name(&lock.slot) || !valid_name(&lock.key_name) {
        return Err(error(&lock.call_span, "参数锁、槽位和键须有有效名称"));
    }
    if lock.input == deletion.key.input
        || lock.input == deletion.version.input
        || lock.input != lock.foreign_key.field
    {
        return Err(error(
            &lock.input_span,
            "锁键须使用原项中与外键同名的独立输入",
        ));
    }
    let foreign = predicate::direct(model, &lock.foreign_key)?;
    if foreign.kind != FieldKind::Reference
        || foreign.nullable
        || foreign.references.as_ref() != Some(&lock.key.model)
    {
        return Err(error(
            &lock.foreign_key.span,
            "锁键须来自直接指向锁声明主键的本表非空外键",
        ));
    }
    Ok(())
}

pub fn check_coverage(plan: &ApiPlan) -> Result<()> {
    let Some((writer, owner)) = plan.delete_lock_conflict() else {
        return Ok(());
    };
    let mut diagnostic = error(
        &writer.span,
        format!(
            "写入口 {} 与同表带锁删除 {} 的参数锁保护不一致",
            writer.name, owner.name
        ),
    )
    .suggest("请核对该表的所有已选写入口。当前仅支持共用同一参数锁和同一外键的删除。");
    let mut origin = error(&owner.span, format!("{} 在此声明带锁删除", owner.name));
    origin.severity = "message".into();
    diagnostic.related.push(*origin);
    if let Action::Delete(delete) = &owner.action
        && let Some(lock) = &delete.lock
    {
        let mut definition = error(
            &lock.declaration_span,
            format!(
                "参数锁 {} 的候选键来自 {}.{}",
                lock.name, delete.model, lock.foreign_key.field
            ),
        );
        definition.severity = "message".into();
        diagnostic.related.push(*definition);
    }
    Err(diagnostic)
}

/// 同一个锁可以由多个根操作引用，身份、所属模块和定义必须一致。
pub fn check_plan(plan: &ApiPlan, mut ids: HashSet<String>) -> Result<()> {
    let mut locks = plan
        .operations
        .iter()
        .filter_map(|op| match &op.action {
            Action::Delete(delete) => Some((op, delete, delete.lock.as_deref()?)),
            _ => None,
        })
        .peekable();
    if locks.peek().is_none() {
        return Ok(());
    }
    assembly::check_packages(&plan.assembly, &mut ids)?;
    for group in &plan.assembly.groups {
        ids.extend(group.members.iter().map(|m| m.id.clone()));
    }
    for op in &plan.operations {
        ids.extend(op.service_calls.iter().filter_map(|s| s.service_id.clone()));
    }
    let mut declarations = HashMap::new();
    let mut names = HashSet::new();
    for (op, delete, lock) in locks {
        if assembly::selected_group(&plan.assembly, op).is_none() {
            return Err(error(&op.span, "带锁删除须由已选根操作直接执行"));
        }
        let module = plan
            .assembly
            .modules
            .iter()
            .chain([&plan.assembly.project])
            .find(|m| m.id == op.module_id)
            .ok_or_else(|| error(&op.span, "找不到锁声明所属的根操作模块"))?;
        let manifest = Path::new(&module.manifest);
        if !manifest.ends_with("package.json")
            || manifest.with_file_name("locks.ts") != Path::new(&lock.declaration_span.file)
        {
            return Err(error(
                &lock.declaration_span,
                "锁声明须位于本模块的 locks.ts",
            ));
        }
        let parent = command::direct_model(plan, op, &lock.key.model)?;
        let model = command::direct_model(plan, op, &delete.model)?;
        check_key(parent, &lock.key)?;
        check(model, delete, lock, &op.span, &op.execute)?;

        let definition = (
            &op.module_id,
            &lock.name,
            &lock.key_name,
            &lock.key,
            &lock.declaration_span,
        );
        if let Some(previous) = declarations.insert(&lock.id, definition) {
            if previous != definition {
                return Err(error(
                    &lock.declaration_span,
                    "同一参数锁身份对应了不同的声明",
                ));
            }
        } else if model::register(&mut ids, &lock.id, &lock.declaration_span)? != lock.id
            || !names.insert((&op.module_id, &lock.name))
        {
            return Err(error(
                &lock.declaration_span,
                "参数锁身份或模块内的名称不一致",
            ));
        }
    }
    Ok(())
}
