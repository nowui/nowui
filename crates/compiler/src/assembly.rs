use std::collections::{HashMap, HashSet};

use nowui_ir::{Action, ApiPlan, Assembly, Operation, OperationGroup, SourceSpan};

use crate::{
    Catalog, Result, aggregate, bounded, command, create, error, grouped, input, model, query,
    service, total,
};

pub fn check_packages(assembly: &Assembly, ids: &mut HashSet<String>) -> Result<()> {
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

struct Scope<'a> {
    catalog: Catalog<'a>,
    required: Vec<String>,
}

/// 操作归属根模块，实际读取的模型和合同归属被调服务所在模块。
fn compile_module(
    module: &input::Module,
    scopes: &mut HashMap<&str, Scope>,
    plan: &mut ApiPlan,
    ids: &mut HashSet<String>,
) -> Result<()> {
    let mut available = HashMap::new();
    for op in &module.operations {
        let id = model::register(ids, &op.id, &op.span)?;
        let provider = op
            .service_calls
            .first()
            .map_or(&module.module_id, |hop| &hop.module_id);
        let scope = scopes
            .get(provider.as_str())
            .ok_or_else(|| error(&op.span, "找不到提供声明的模块"))?;
        let catalog = &scope.catalog;
        let action = match &op.action {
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
            service_calls: op.service_calls.clone(),
            execute: op.execute.clone(),
            action,
        };
        available.insert(id, (provider, operation));
    }

    for group in plan
        .assembly
        .groups
        .iter()
        .filter(|g| g.module_id == module.module_id)
    {
        for member in &group.members {
            let (provider, operation) = available
                .remove(&member.id)
                .ok_or_else(|| error(&member.span, "操作重复加入集合或不属于此模块"))?;
            if member.name != operation.name || member.declaration != operation.span {
                return Err(error(&member.span, "集合成员的身份与实际声明不符"));
            }
            if group.selected_at.is_some() {
                let required = &mut scopes
                    .get_mut(provider.as_str())
                    .expect("已核对来源模块")
                    .required;
                match &operation.action {
                    Action::Query(q) => {
                        required.push(q.model.clone());
                        required.extend(q.exists.iter().map(|e| e.foreign_key.model.clone()));
                    }
                    Action::BoundedQuery(q) => required.push(q.model.clone()),
                    Action::CollectionSave(q) => {
                        required.extend([q.key.field.model.clone(), q.version.field.model.clone()])
                    }
                    Action::CollectionQuery(q) => {
                        required.extend([q.key.field.model.clone(), q.version.field.model.clone()])
                    }
                    Action::AggregateQuery(q) => required.push(q.model.clone()),
                    Action::TotalQuery(q) => required.push(q.model.clone()),
                    Action::GroupedQuery(q) => {
                        required.extend([q.model.clone(), q.child_model.clone()])
                    }
                    Action::Command(c) => required.push(c.model.clone()),
                    Action::VariantCommand(c) => required.push(c.branches[0].command.model.clone()),
                    Action::Create(c) => {
                        required.extend([c.parent.model.clone(), c.child.model.clone()])
                    }
                    Action::Delete(d) => required.push(d.model.clone()),
                }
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

// 入选模型及其外键依赖构成一个闭包。共享和递归引用只展开一次。
fn include_models(scope: Scope, used_ids: &mut HashSet<String>, span: &SourceSpan) -> Result<()> {
    let Scope {
        catalog,
        mut required,
    } = scope;
    while let Some(name) = required.pop() {
        let model = catalog.model(&name, span)?;
        if used_ids.insert(model.id.clone()) {
            required.extend(model.fields.iter().filter_map(|f| f.references.clone()));
        }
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
        scopes.insert(
            module.module_id.as_str(),
            Scope {
                catalog,
                required: Vec::new(),
            },
        );
    }
    for module in &input.modules {
        compile_module(module, &mut scopes, &mut plan, &mut ids)?;
    }
    let mut used = HashSet::new();
    for scope in scopes.into_values() {
        include_models(scope, &mut used, &plan.assembly.application.span)?;
    }
    plan.models = models
        .into_iter()
        .flatten()
        .filter(|m| used.contains(&m.id))
        .collect();
    let mut tables = HashSet::new();
    for model in &plan.models {
        if !tables.insert(&model.table) {
            return Err(error(
                &model.span,
                "已选模块映射到同一张物理表，请明确模型归属",
            ));
        }
    }
    let mut selected = HashMap::new();
    for group in &plan.assembly.groups {
        if let Some(site) = &group.selected_at {
            for (index, member) in group.members.iter().enumerate() {
                selected.insert(&member.id, (site.start, index));
            }
        }
    }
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
    crate::delete_lock::check_coverage(&plan)?;
    Ok(plan)
}
