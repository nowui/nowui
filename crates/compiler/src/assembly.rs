use std::collections::{HashMap, HashSet};

use nowui_ir::{
    Action, ApiPlan, Assembly, GroupMember, Model, Operation, OperationGroup, SourceSpan,
};

use crate::{
    Catalog, Result, aggregate, bounded, command, create, error, grouped, input, model, query,
    service, total,
};

pub fn check_packages(assembly: &Assembly, ids: &mut HashSet<String>) -> Result<()> {
    if let Some(span) = assembly.invalid_group_span() {
        return Err(error(
            span,
            "操作集合的选用或成员位置与声明范围、原文件或顺序不符",
        ));
    }
    for group in assembly
        .groups
        .iter()
        .filter(|group| group.selected_at.is_some())
    {
        assembly
            .check_group_source(group)
            .map_err(|(span, reason)| error(span, reason))?;
    }
    model::register(ids, &assembly.application.id, &assembly.application.span)?;
    let mut names = HashSet::new();
    for package in std::iter::once(&assembly.project).chain(&assembly.modules) {
        let span = SourceSpan {
            file: package.manifest.clone(),
            start: 0,
            end: 1,
        };
        model::register(ids, &package.id, &span)?;
        if !names.insert(&package.name) {
            return Err(error(&span, "同一包名不能解析为多个模块实例"));
        }
    }
    Ok(())
}

pub fn selected_group<'a>(assembly: &'a Assembly, op: &Operation) -> Option<&'a OperationGroup> {
    assembly.groups.iter().find(|group| {
        group.module_id == op.module_id
            && group.selected_at.is_some()
            && group.members.iter().any(|member| {
                member.id == op.id && member.name == op.name && member.declaration == op.span
            })
    })
}

/// 操作归属根模块，实际读取的模型和合同归属被调服务所在模块。
fn compile_module(
    module: &input::Module,
    scopes: &HashMap<&str, Catalog>,
    plan: &mut ApiPlan,
    ids: &mut HashSet<String>,
) -> Result<()> {
    crate::authentication::check_contracts(module)?;
    let mut available = HashMap::new();
    for op in &module.operations {
        let id = model::register(ids, &op.id, &op.span)?;
        let provider = op
            .service_calls
            .first()
            .map_or(&module.module_id, |hop| &hop.module_id);
        let catalog = scopes
            .get(provider.as_str())
            .ok_or_else(|| error(&op.span, "找不到提供声明的模块"))?;
        let action = match &op.action {
            input::Action::Authentication(a) => {
                Action::Authentication(Box::new(crate::authentication::compile(catalog, op, a)?))
            }
            input::Action::Query(q) => Action::Query(query::compile(catalog, op, q)?),
            input::Action::BoundedQuery(q) => {
                Action::BoundedQuery(Box::new(bounded::compile(catalog, op, q)?))
            }
            input::Action::CollectionSave(q) => {
                Action::CollectionSave(Box::new(crate::collection::save(catalog, op, q)?))
            }
            input::Action::CollectionQuery(q) => {
                Action::CollectionQuery(Box::new(crate::collection::compile(catalog, op, q)?))
            }
            input::Action::AggregateQuery(q) => {
                Action::AggregateQuery(Box::new(aggregate::compile(catalog, op, q)?))
            }
            input::Action::TotalQuery(q) => {
                Action::TotalQuery(Box::new(total::compile(catalog, op, q)?))
            }
            input::Action::GroupedQuery(q) => {
                Action::GroupedQuery(Box::new(grouped::compile(catalog, op, q)?))
            }
            input::Action::Command(c) => Action::Command(command::compile(catalog, op, c)?),
            input::Action::VariantCommand(c) => {
                Action::VariantCommand(Box::new(crate::variant::compile(catalog, op, c)?))
            }
            input::Action::Create(c) => Action::Create(Box::new(create::compile(catalog, op, c)?)),
            input::Action::Delete(d) => Action::Delete(command::delete(catalog, op, d)?),
        };
        let operation = Operation {
            module_id: module.module_id.clone(),
            id: id.clone(),
            name: op.name.clone(),
            span: op.span.clone(),
            access: op.access.clone(),
            service_calls: op.service_calls.clone(),
            execute: op.execute.clone(),
            action,
        };
        available.insert(id, operation);
    }

    let mut first_use = HashMap::new();
    for group in plan
        .assembly
        .groups
        .iter()
        .filter(|g| g.module_id == module.module_id)
    {
        for member in &group.members {
            if let Some(first) = first_use.insert(&member.id, &member.span) {
                let mut diagnostic = error(&member.span, "同一操作只能加入一个集合一次")
                    .suggest("移除重复成员，保留操作在所属集合中的唯一引用。");
                for (site, message) in [
                    (&member.declaration, "操作在此声明"),
                    (first, "操作在此首次加入集合"),
                ] {
                    let mut related = error(site, message);
                    related.severity = "message".into();
                    diagnostic.related.push(*related);
                }
                return Err(diagnostic);
            }
            let operation = available
                .remove(&member.id)
                .ok_or_else(|| error(&member.span, "操作不属于此模块"))?;
            if member.name != operation.name || member.declaration != operation.span {
                return Err(error(&member.span, "集合成员的身份与实际声明不符"));
            }
            if group.selected_at.is_some() {
                plan.operations.push(operation);
            }
        }
    }
    if let Some(op) = module
        .operations
        .iter()
        .find(|op| available.contains_key(&op.id))
    {
        return Err(error(&op.span, "请把公开操作加入本模块的一个具名操作集合"));
    }

    Ok(())
}

// 编译与重读都从实际执行模块出发，再沿同模块外键补齐隐含依赖。
fn selected_models<'a>(
    operations: &[Operation],
    models: impl Iterator<Item = &'a Model>,
) -> Result<HashSet<String>> {
    let catalog: HashMap<_, _> = models
        .map(|m| ((m.module_id.as_str(), m.name.as_str()), m))
        .collect();
    let mut used = HashSet::new();
    let mut required: Vec<&str> = Vec::new();
    for op in operations {
        match &op.action {
            Action::Authentication(auth) => {
                if let Some(input) = auth.intent.source() {
                    required.push(&input.field.model);
                }
            }
            Action::Query(q) => {
                required.push(&q.model);
                required.extend(q.exists.iter().map(|e| e.foreign_key.model.as_str()));
            }
            Action::BoundedQuery(q) => required.push(&q.model),
            Action::CollectionSave(q) => {
                required.push(&q.key.field.model);
                required.push(&q.version.field.model);
            }
            Action::CollectionQuery(q) => {
                required.push(&q.key.field.model);
                required.push(&q.version.field.model);
            }
            Action::AggregateQuery(q) => required.push(&q.model),
            Action::TotalQuery(q) => required.push(&q.model),
            Action::GroupedQuery(q) => {
                required.push(&q.model);
                required.push(&q.child_model);
            }
            Action::Command(c) => required.push(&c.model),
            Action::VariantCommand(c) => {
                required.extend(c.branches.iter().map(|b| b.command.model.as_str()));
            }
            Action::Create(c) => {
                required.push(&c.parent.model);
                required.push(&c.child.model);
            }
            Action::Delete(d) => required.push(&d.model),
        }
        while let Some(name) = required.pop() {
            let model = catalog
                .get(&(op.provider_id(), name))
                .ok_or_else(|| error(&op.span, format!("执行模块缺少模型 {name}")))?;
            if used.insert(model.id.clone()) {
                required.extend(model.fields.iter().filter_map(|f| f.references.as_deref()));
            }
        }
    }
    Ok(used)
}

// 集合按应用选用位置排序，集合内部保持声明顺序。
fn selected_members(assembly: &Assembly) -> impl Iterator<Item = (&str, &GroupMember)> {
    let mut groups: Vec<_> = assembly
        .groups
        .iter()
        .filter_map(|group| Some((group.selected_at.as_ref()?.start, group)))
        .collect();
    groups.sort_by_key(|(start, _)| *start);
    groups.into_iter().flat_map(|(_, group)| {
        group
            .members
            .iter()
            .map(|member| (group.module_id.as_str(), member))
    })
}

pub fn check_selection(plan: &ApiPlan, ids: &mut HashSet<String>) -> Result<()> {
    let assembly = &plan.assembly;
    check_packages(assembly, ids)?;
    let modules: HashSet<_> = std::iter::once(&assembly.project)
        .chain(&assembly.modules)
        .map(|m| &m.id)
        .collect();

    for group in &assembly.groups {
        if !modules.contains(&group.module_id) || group.members.is_empty() {
            return Err(error(&group.span, "操作集合须属于本次装配的模块且含有成员"));
        }
        for member in &group.members {
            model::register(ids, &member.id, &member.declaration)?;
        }
    }
    let selected: Vec<_> = selected_members(assembly).collect();
    if selected.len() != plan.operations.len() {
        return Err(error(
            &assembly.application.span,
            "选中集合与计划中的操作数量不一致",
        ));
    }
    for ((module, member), op) in selected.into_iter().zip(&plan.operations) {
        if module != op.module_id
            || member.id != op.id
            || member.name != op.name
            || member.declaration != op.span
        {
            return Err(error(
                &member.span,
                "选中集合与计划中的操作归属、声明或顺序不一致",
            ));
        }
    }
    let used = selected_models(&plan.operations, plan.models.iter())?;
    if let Some(extra) = plan.models.iter().find(|m| !used.contains(m.id.as_str())) {
        return Err(error(&extra.span, "模型不在已选操作及其外键依赖范围内"));
    }
    Ok(())
}

pub fn validate(input: &input::Input) -> Result<ApiPlan> {
    let mut ids = HashSet::new();
    check_packages(&input.assembly, &mut ids)?;
    service::check(input, &mut ids)?;
    let mut plan = ApiPlan {
        build_id: String::new(),
        revision: input.revision.clone(),
        max_request_bytes: 256 * 1024,
        assembly: input.assembly.clone(),
        models: Vec::new(),
        operations: Vec::new(),
    };
    // 先收齐声明再处理调用。调用方与提供方的解析顺序不影响结果。
    let mut models = Vec::new();
    for module in &input.modules {
        models.push(model::models(module, &mut ids)?);
    }
    let mut scopes = HashMap::new();
    for (module, models) in input.modules.iter().zip(&models) {
        let mut catalog = Catalog {
            models: models.iter().map(|m| (m.name.as_str(), m)).collect(),
            locks: HashMap::new(),
            contracts: module
                .contracts
                .iter()
                .map(|c| (c.name.as_str(), c))
                .collect(),
        };
        for lock in &module.locks {
            model::register(&mut ids, &lock.id, &lock.declaration_span)?;
            let parent = catalog.model(&lock.key.model, &lock.key.span)?;
            crate::delete_lock::check_key(parent, &lock.key)?;
            catalog.locks.insert(&lock.id, lock);
        }
        scopes.insert(module.module_id.as_str(), catalog);
    }
    for module in &input.modules {
        compile_module(module, &scopes, &mut plan, &mut ids)?;
    }
    drop(scopes);
    let mut models: Vec<_> = models.into_iter().flatten().collect();
    let used = selected_models(&plan.operations, models.iter())?;
    models.retain(|m| used.contains(&m.id));
    plan.models = models;
    let mut tables = HashSet::new();
    for model in &plan.models {
        if !tables.insert(&model.table) {
            return Err(error(
                &model.span,
                "已选模块映射到同一张物理表，请明确模型归属",
            ));
        }
    }
    let selected: HashMap<_, _> = selected_members(&plan.assembly)
        .enumerate()
        .map(|(index, (_, member))| (&member.id, index))
        .collect();
    plan.operations.sort_by_key(|op| selected[&op.id]);
    for op in &plan.operations {
        if matches!(op.action, Action::CollectionSave(_)) {
            plan.collection_save_relation(op)
                .map_err(|(span, reason)| error(span, reason))?;
        }
        if matches!(op.action, Action::CollectionQuery(_)) {
            plan.collection_relation(op)
                .map_err(|(span, reason)| error(span, reason))?;
        }
    }
    plan.check_access()
        .map_err(|(span, reason)| error(span, reason))?;
    plan.check_recovery()
        .map_err(|(span, reason)| error(span, reason))?;
    plan.check_protection()
        .map_err(|(span, reason)| error(span, reason))?;
    crate::delete_lock::check_coverage(&plan)?;
    Ok(plan)
}
