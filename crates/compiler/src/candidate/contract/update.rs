//! 批量命令共用同一对守卫。每支单独核对完整输入，实际授权和提交状态由执行端核实。
use super::{
    Branch, Contract, Field, Input, InputField, Kind, Output, Selection, approved_output, contract,
    direct_fields, public_name, public_value, reject_conditional_keys,
};
use crate::{command, service};
use nowui_ir::{ApiPlan, Assignment, Command, Delete, FieldKind, Model, Operation, VariantCommand};
use std::collections::{HashMap, HashSet};

fn fields<'a>(
    model: &'a Model,
    items: &str,
    approved: &[String],
    guards: [&'a Assignment; 2],
    set: &'a [Assignment],
    optional: bool,
) -> Result<Vec<InputField<'a>>, String> {
    let mut paths: HashSet<_> = approved.iter().map(String::as_str).collect();
    if paths.len() != approved.len() {
        return Err("批准的命令输入路径重复".into());
    }
    let mut columns = HashSet::new();
    let mut currencies = HashMap::new();
    // 守卫都是必填项。只有普通增量更新允许逐项省略赋值。
    let [key, version] = guards;
    let [primary, previous] = command::guard_fields(model, key, version).map_err(|e| e.message)?;
    let mut sources = vec![(key, primary, false), (version, previous, false)];
    for mapping in set {
        let field = crate::field(model, &mapping.field, &mapping.span).map_err(|e| e.message)?;
        command::check_target(model, field, &mapping.span).map_err(|e| e.message)?;
        if !columns.insert(&field.id) {
            return Err("命令的输入与原字段须一一对应".into());
        }
        if field.kind == FieldKind::Currency {
            currencies.insert(field.id.as_str(), mapping.input.as_str());
        }
        sources.push((mapping, field, optional));
    }
    let mut fields = Vec::with_capacity(sources.len());
    for (mapping, column, optional) in sources {
        let name = &mapping.input;
        let path = format!("{items}.{name}");
        if !public_name(name) || !paths.remove(path.as_str()) {
            return Err(format!("命令输入 {path} 不安全、重复或未经批准"));
        }
        let value = public_value(column, &currencies, mapping.input_constraint.as_deref())
            .map_err(|reason| format!("输入 {path} {reason}"))?;
        fields.push(InputField {
            field: Field { name, value },
            optional,
        });
    }
    if !paths.is_empty() {
        return Err("批准范围含命令未声明的输入路径".into());
    }
    Ok(fields)
}

fn batch_update<'a>(
    model: &'a Model,
    update: &'a Command,
    source: Option<&str>,
    approved: &[String],
) -> Result<Input<'a>, String> {
    if update.precondition.is_some() {
        return Err("当前候选不支持带前置状态的集合更新".into());
    }
    if !public_name(&update.items)
        || !command::valid_batch(update.min_items, update.max_items)
        || !(1..=32).contains(&update.set.len())
    {
        return Err("集合更新的数组名、批量范围或赋值数量无效".into());
    }
    let path = match source {
        Some(prefix) => format!("{prefix}.{}", update.items),
        None => update.items.clone(),
    };
    let fields = fields(
        model,
        &path,
        approved,
        [&update.key, &update.version],
        &update.set,
        source.is_none(),
    )?;
    Ok(Input::BatchUpdate {
        name: &update.items,
        min_items: update.min_items,
        max_items: update.max_items,
        fields,
    })
}

fn confirmation_model<'a>(
    plan: &'a ApiPlan,
    op: &Operation,
    name: &str,
    scope: &Selection,
) -> Result<&'a Model, String> {
    if !scope.output.is_empty() {
        return Err("只确认提交的命令不能批准输出字段".into());
    }
    let model = command::direct_model(plan, op, name).map_err(|e| e.message)?;
    reject_conditional_keys(model)?;
    Ok(model)
}

pub(in crate::candidate) fn delete<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    deletion: &'a Delete,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    if deletion.lock.is_some() {
        return Err("当前客户端候选不支持带参数锁的删除".into());
    }
    let model = confirmation_model(plan, op, &deletion.model, scope)?;
    if !public_name(&deletion.items)
        || !command::valid_batch(deletion.min_items, deletion.max_items)
    {
        return Err("删除的数组名或批量范围无效".into());
    }
    let input = Input::BatchDelete {
        name: &deletion.items,
        min_items: deletion.min_items,
        max_items: deletion.max_items,
        fields: fields(
            model,
            &deletion.items,
            &scope.input,
            [&deletion.key, &deletion.version],
            &[],
            false,
        )?,
    };
    Ok(contract(
        op,
        Kind::Command { recovery: None },
        input,
        Output::Void,
    ))
}

pub(in crate::candidate) fn variant<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    variant: &'a VariantCommand,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    let model = confirmation_model(plan, op, &variant.branches[0].command.model, scope)?;
    let tag = format!("{}.{}", variant.source, variant.tag);
    if !public_name(&variant.source) || !public_name(&variant.tag) || scope.input != [tag.as_str()]
    {
        return Err(format!("互斥命令的根输入只批准判别字段 {tag}"));
    }
    let approved = scope.branches.as_ref().ok_or("须逐支批准完整的互斥输入")?;
    let mut branches = Vec::new();
    for branch in &variant.branches {
        let selection = approved
            .iter()
            .find(|b| b.name == branch.name)
            .ok_or_else(|| format!("缺少分支 {} 的批准", branch.name))?;
        if !public_name(&branch.name) {
            return Err("互斥分支名不能安全导出".into());
        }
        let input = batch_update(
            model,
            &branch.command,
            Some(&variant.source),
            &selection.input,
        )
        .map_err(|reason| format!("分支 {} {reason}", branch.name))?;
        branches.push(Branch {
            name: &branch.name,
            input,
        });
    }
    let input = Input::VariantUpdate {
        name: &variant.source,
        tag: &variant.tag,
        branches,
    };
    Ok(contract(
        op,
        Kind::Command { recovery: None },
        input,
        Output::Void,
    ))
}

pub(in crate::candidate) fn update<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    update: &'a Command,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    let provider = service::provider(
        &plan.assembly,
        &op.module_id,
        &op.span,
        &op.execute,
        &op.service_calls,
    )
    .map_err(|e| e.message)?;
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == provider && m.name == update.model)
        .ok_or("命令模型与实际提供方不符")?;
    reject_conditional_keys(model)?;
    let input = batch_update(model, update, None, &scope.input)?;
    // read_plan 已核对同批主键、读回次序、原列与容量。实际交付条数不能超过输入上限。
    let output = match &update.result {
        None if scope.output.is_empty() => Output::Void,
        None => return Err("只确认提交的命令不能批准输出字段".into()),
        Some(result) => Output::List {
            name: &result.name,
            max_items: update.max_items,
            fields: approved_output(scope, |paths| {
                direct_fields(model, &result.projection, &result.name, paths)
            })?,
        },
    };
    Ok(contract(
        op,
        Kind::Command {
            recovery: update.recovery,
        },
        input,
        output,
    ))
}
