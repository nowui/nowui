use std::collections::{HashMap, HashSet};

use nowui_ir::{Action, ApiPlan, Assembly, Operation, SourceSpan};

use crate::{Catalog, Result, bounded, command, create, error, grouped, input, model, query};

fn check_packages(assembly: &Assembly, ids: &mut HashSet<String>) -> Result<()> {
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

/// 同一模块先核对全部声明的身份与归属。只从选中的集合计算交付范围。
fn compile_module(
    module: &input::Module,
    plan: &mut ApiPlan,
    ids: &mut HashSet<String>,
) -> Result<()> {
    let models = model::models(module, ids)?;
    let catalog = Catalog {
        models: models.iter().map(|m| (m.name.as_str(), m)).collect(),
        contracts: module
            .contracts
            .iter()
            .map(|c| (c.name.as_str(), c))
            .collect(),
    };
    let mut available = HashMap::new();
    for op in &module.operations {
        let id = model::register(ids, &op.id, &op.span)?;
        let action = match &op.action {
            input::Action::Query(q) => Action::Query(query::compile(&catalog, op, q)?),
            input::Action::BoundedQuery(q) => {
                Action::BoundedQuery(Box::new(bounded::compile(&catalog, op, q)?))
            }
            input::Action::GroupedQuery(q) => {
                Action::GroupedQuery(Box::new(grouped::compile(&catalog, op, q)?))
            }
            input::Action::Command(c) => Action::Command(command::compile(&catalog, op, c)?),
            input::Action::Create(c) => Action::Create(Box::new(create::compile(&catalog, op, c)?)),
            input::Action::Delete(d) => Action::Delete(command::delete(&catalog, op, d)?),
        };
        available.insert(
            id.clone(),
            Operation {
                module_id: module.module_id.clone(),
                id,
                name: op.name.clone(),
                span: op.span.clone(),
                service_calls: Vec::new(),
                execute: op.execute.clone(),
                action,
            },
        );
    }

    let mut required = Vec::new();
    for group in plan
        .assembly
        .groups
        .iter()
        .filter(|g| g.module_id == module.module_id)
    {
        for member in &group.members {
            let operation = available
                .remove(&member.id)
                .ok_or_else(|| error(&member.span, "操作重复加入集合或不属于此模块"))?;
            if member.name != operation.name || member.declaration != operation.span {
                return Err(error(&member.span, "集合成员的身份与实际声明不符"));
            }
            if group.selected_at.is_some() {
                match &operation.action {
                    Action::Query(q) => required.push(q.model.clone()),
                    Action::BoundedQuery(q) => required.push(q.model.clone()),
                    Action::GroupedQuery(q) => {
                        required.extend([q.model.clone(), q.child_model.clone()])
                    }
                    Action::Command(c) => required.push(c.model.clone()),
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

    // 入选模型及其外键依赖构成一个闭包。共享和递归引用只展开一次。
    let mut used = HashSet::new();
    while let Some(name) = required.pop() {
        if used.insert(name.clone()) {
            let model = catalog.model(&name, &plan.assembly.application.span)?;
            required.extend(model.fields.iter().filter_map(|f| f.references.clone()));
        }
    }
    plan.models
        .extend(models.into_iter().filter(|m| used.contains(&m.name)));
    Ok(())
}

pub fn validate(input: &input::Input) -> Result<ApiPlan> {
    let mut ids = HashSet::new();
    check_packages(&input.assembly, &mut ids)?;
    let mut plan = ApiPlan {
        build_id: String::new(),
        revision: input.revision.clone(),
        max_request_bytes: 256 * 1024,
        assembly: input.assembly.clone(),
        models: Vec::new(),
        operations: Vec::new(),
    };
    for module in &input.modules {
        compile_module(module, &mut plan, &mut ids)?;
    }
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
    Ok(plan)
}
