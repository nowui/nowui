//! 只交付原父子输入。缺项由服务端按原合同处理，不能下发默认值或生成列。
use super::{
    Contract, CreateRows, Field, Input, InputField, Kind, Output, Selection, approved_output,
    contract, direct_fields, public_name, public_value, reject_conditional_keys,
};
use nowui_ir::{ApiPlan, Create, FieldKind, Insert, Model, Operation};
use std::collections::{HashMap, HashSet};

fn rows<'a>(
    model: &'a Model,
    spec: &'a Insert,
    prefix: &str,
    paths: &mut HashSet<&str>,
) -> Result<CreateRows<'a>, String> {
    reject_conditional_keys(model)?;
    if !public_name(&spec.items) || spec.values.is_empty() {
        return Err("创建须有安全的数组名及可核准的输入列".into());
    }
    let mut fields = Vec::with_capacity(spec.values.len());
    for mapping in &spec.values {
        let name = &mapping.input;
        let path = format!("{prefix}.{name}");
        if !public_name(name) || !paths.remove(path.as_str()) {
            return Err(format!("创建输入 {path} 不安全、重复或未经批准"));
        }
        let column = crate::field(model, &mapping.field, &mapping.span).map_err(|e| e.message)?;
        if !matches!(
            column.kind,
            FieldKind::Text | FieldKind::Boolean | FieldKind::Integer
        ) {
            return Err(format!("创建输入 {path} 暂只支持文本、布尔和普通整数"));
        }
        let value = public_value(column, &HashMap::new(), mapping.input_constraint.as_deref())?;
        fields.push(InputField {
            field: Field { name, value },
            optional: mapping.optional,
        });
    }
    Ok(CreateRows {
        name: &spec.items,
        min_items: spec.min_items,
        max_items: spec.max_items,
        fields,
    })
}

pub(in crate::candidate) fn create<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    spec: &'a Create,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    // read_plan 已核对父子所属模块、两端键、创建默认和原序单键返回。
    let parent =
        crate::command::write_model(plan, op, &spec.parent.model).map_err(|e| e.message)?;
    let child = crate::command::write_model(plan, op, &spec.child.model).map_err(|e| e.message)?;
    let mut paths: HashSet<_> = scope.input.iter().map(String::as_str).collect();
    if paths.len() != scope.input.len() {
        return Err("创建输入路径重复".into());
    }
    let nested = format!("{}.{}", spec.parent.items, spec.child.items);
    let input = Input::BatchCreate {
        parent: rows(parent, &spec.parent, &spec.parent.items, &mut paths)?,
        max_total_items: spec.max_total_items,
        child: rows(child, &spec.child, &nested, &mut paths)?,
    };
    if !paths.is_empty() {
        return Err("批准范围含创建未声明的输入路径".into());
    }
    let output = Output::List {
        name: &spec.result.name,
        max_items: spec.parent.max_items,
        fields: approved_output(scope, |paths| {
            direct_fields(parent, &spec.result.projection, &spec.result.name, paths)
        })?,
    };
    Ok(contract(
        op,
        Kind::Command {
            recovery: Some(spec.recovery),
        },
        input,
        output,
    ))
}
