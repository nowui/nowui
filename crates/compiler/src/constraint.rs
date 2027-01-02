//! 请求只收紧本次输入。模型默认值、输出和其他操作仍使用原字段。
use crate::{Result, command, error, field, model};
use nowui_ir::{Action, ApiPlan, Assignment, Command, Field, FieldKind, InputConstraint};
use std::collections::HashMap;

pub fn check(field: &Field, rule: &InputConstraint) -> Result<()> {
    let span = &rule.span;
    if rule.field_id != field.id {
        return Err(error(&rule.source_span, "请求限制与实际字段的身份不符"));
    }
    if !matches!(
        field.kind,
        FieldKind::Text | FieldKind::Integer | FieldKind::Boolean
    ) {
        return Err(error(span, "当前 with 只支持文本、普通整数和布尔输入"));
    }
    if rule.nullable == Some(true) {
        return Err(error(span, "with 不能放宽可空性"));
    }
    if let Some(length) = rule.max_length
        && (field.kind != FieldKind::Text || length == 0 || length > field.max_length.unwrap_or(0))
    {
        return Err(error(span, "maxLength 须为不超过原文本上限的正整数"));
    }
    if rule.min.is_some() || rule.max.is_some() {
        if field.kind != FieldKind::Integer {
            return Err(error(span, "只有普通整数输入可以设置 min 或 max"));
        }
        let (base_min, base_max) = model::integer_bounds(field)?;
        let min = rule.min.unwrap_or(base_min);
        let max = rule.max.unwrap_or(base_max);
        if min < base_min || max > base_max || min > max {
            return Err(error(
                span,
                format!("输入上下限须在 {base_min} 至 {base_max} 内，且下限不得超过上限"),
            ));
        }
    } else if rule.max_length.is_none() && rule.nullable.is_none() {
        return Err(error(span, "with 需要至少一项局部限制"));
    }
    Ok(())
}

pub fn check_key(key: &Assignment) -> Result<()> {
    if let Some(rule) = &key.input_constraint {
        return Err(error(&rule.span, "键和版本条件不能附加输入限制"));
    }
    Ok(())
}

/// 只有这三种用途允许局部限制。计划核验与差异比较共用同一份映射。
pub struct Input<'a> {
    pub path: String,
    pub model: &'a str,
    pub field: &'a str,
    pub optional: bool,
    pub rule: Option<&'a InputConstraint>,
}

/// 普通增量更新允许省略赋值。互斥命令中，选定分支后整组必填。
pub fn update_inputs<'a>(command: &'a Command, source: Option<&str>) -> Vec<Input<'a>> {
    let items = match source {
        Some(name) => format!("{name}.{}", command.items),
        None => command.items.clone(),
    };
    command
        .set
        .iter()
        .map(|a| Input {
            path: format!("{items}.{}", a.input),
            model: &command.model,
            field: &a.field,
            optional: source.is_none(),
            rule: a.input_constraint.as_deref(),
        })
        .collect()
}

pub fn filter_and_create_inputs(action: &Action) -> Vec<Input<'_>> {
    let mut inputs = Vec::new();
    match action {
        Action::Authentication(auth) => {
            use nowui_ir::AuthenticationIntent;
            let (path, source, rule) = match &auth.intent {
                AuthenticationIntent::LoginWithPassword { user_account, .. } => {
                    ("userAccount", user_account, None)
                }
                AuthenticationIntent::SendLoginCode {
                    phone,
                    input_constraint,
                    ..
                } => ("phone", phone, Some(input_constraint.as_ref())),
                AuthenticationIntent::LoginWithSms { .. } => return inputs,
            };
            inputs.push(Input {
                path: path.into(),
                model: &source.field.model,
                field: &source.field.field,
                optional: false,
                rule,
            });
        }
        Action::Query(q) => {
            for f in &q.filters {
                inputs.push(Input {
                    path: f.input.clone(),
                    model: &f.field.model,
                    field: &f.field.field,
                    optional: !f.required,
                    rule: f.input_constraint.as_deref(),
                });
            }
        }
        Action::Create(c) => {
            let parent = &c.parent.items;
            let child = format!("{parent}.{}", c.child.items);
            for (prefix, insert) in [(parent, &c.parent), (&child, &c.child)] {
                for v in &insert.values {
                    inputs.push(Input {
                        path: format!("{prefix}.{}", v.input),
                        model: &insert.model,
                        field: &v.field,
                        optional: v.optional,
                        rule: v.input_constraint.as_deref(),
                    });
                }
            }
        }
        _ => {}
    }
    inputs
}

/// 比较或生成候选时也要独立核对计划中的绑定，不能只依据 buildId。
pub fn check_plan(plan: &ApiPlan) -> Result<()> {
    let fields: HashMap<_, _> = plan
        .models
        .iter()
        .flat_map(|m| {
            m.fields
                .iter()
                .map(|f| ((m.module_id.as_str(), m.name.as_str(), f.name.as_str()), f))
        })
        .collect();
    for op in &plan.operations {
        let mut parameters = filter_and_create_inputs(&op.action);
        match &op.action {
            Action::GroupedQuery(q) => crate::grouped::check_bounds(op, q)?,
            Action::Command(c) => {
                command::check_plan(plan, op, c)?;
                parameters.extend(update_inputs(c, None));
            }
            Action::VariantCommand(v) => {
                crate::variant::check(v)?;
                let model = command::write_model(plan, op, &v.branches[0].command.model)?;
                for branch in &v.branches {
                    let c = &branch.command;
                    if branch.execute.file != op.execute.file || c.span.file != op.execute.file {
                        return Err(error(
                            &branch.execute,
                            "互斥分支的执行点和集合须位于根操作内",
                        ));
                    }
                    command::guard_fields(model, &c.key, &c.version)?;
                    let value = &c.set[0];
                    command::check_target(
                        model,
                        field(model, &value.field, &value.span)?,
                        &value.span,
                    )?;
                    parameters.extend(update_inputs(c, Some(&v.source)));
                }
            }
            Action::Delete(d) => {
                let model = command::write_model(plan, op, &d.model)?;
                if d.items.is_empty() || !command::valid_batch(d.min_items, d.max_items) {
                    return Err(error(&d.span, "删除须使用具名集合，项数须在 1 至 100 内"));
                }
                command::guard_fields(model, &d.key, &d.version)?;
            }
            _ => {}
        }
        for input in parameters {
            let field = fields
                .get(&(op.provider_id(), input.model, input.field))
                .ok_or_else(|| {
                    let span = input.rule.map_or(&op.span, |rule| &rule.source_span);
                    error(span, "找不到请求输入的原字段")
                })?;
            if field.kind == FieldKind::Reference && !matches!(op.action, Action::Query(_)) {
                return Err(error(&op.span, "创建和更新不能从请求直接写入外键"));
            }
            if let Some(rule) = input.rule {
                check(field, rule)?;
            }
        }
    }
    Ok(())
}
