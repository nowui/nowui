//! 分页的字段来源留在正式计划。公开输入单独说明能否省略和能否传入 null。
use super::{
    Contract, Field, Input, InputField, Kind, Output, Selection, Value, approved_output, contract,
    fields, public_name, public_value,
};
use nowui_ir::{ApiPlan, FieldKind, FieldRef, MAX_SAFE_INTEGER, Model, Operation, Operator};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PageInput<'a> {
    min_page_index: u32,
    default_page_index: u32,
    max_page_index: i64,
    min_page_size: u32,
    default_page_size: u32,
    max_page_size: u32,
    max_offset: u32,
    fields: Vec<InputField<'a>>,
    // 只给同次受信前端。公开的 UUID 类型不能证明主键身份或排序。
    #[serde(skip)]
    pub(super) ordered_list: Option<super::ListColumns<'a>>,
}

fn related_model<'a>(plan: &'a ApiPlan, base: &Model, name: &str) -> Result<&'a Model, String> {
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == base.module_id && m.name == name)
        .ok_or("找不到同一模块内的分页关联模型")?;
    super::reject_conditional_keys(model)?;
    if !model
        .fields
        .iter()
        .any(|f| f.kind == FieldKind::PrimaryKey && !f.nullable)
    {
        return Err("分页关联缺少目标主键".into());
    }
    Ok(model)
}

fn source<'a>(
    plan: &'a ApiPlan,
    base: &'a Model,
    reference: &FieldRef,
) -> Result<&'a nowui_ir::Field, String> {
    let target = if let Some(via) = &reference.via {
        let foreign = base
            .fields
            .iter()
            .find(|f| f.name == *via)
            .ok_or("找不到分页关联键")?;
        if foreign.kind != FieldKind::Reference
            || foreign.nullable
            || foreign.references.as_ref() != Some(&reference.model)
        {
            return Err("分页关联必须沿已确认的非空外键".into());
        }
        related_model(plan, base, &reference.model)?
    } else if reference.model == base.name {
        base
    } else {
        return Err("跨模型分页字段缺少关联来源".into());
    };
    target
        .fields
        .iter()
        .find(|f| f.name == reference.field)
        .ok_or("找不到分页字段的实际声明".into())
}

fn filters<'a>(
    plan: &'a ApiPlan,
    base: &'a Model,
    query: &'a nowui_ir::Query,
    scope: &Selection,
) -> Result<Vec<InputField<'a>>, String> {
    let mut paths: HashSet<_> = scope.input.iter().map(String::as_str).collect();
    if paths.len() != scope.input.len() || !paths.remove("pageIndex") || !paths.remove("pageSize") {
        return Err("分页批准范围须完整列出 pageIndex 和 pageSize，输入路径不能重复".into());
    }
    let currencies = HashMap::new();
    let mut filters = Vec::new();
    for condition in &query.filters {
        let name = &condition.input;
        if !public_name(name) || name == "cursor" || !paths.remove(name.as_str()) {
            return Err("分页筛选输入未获准或名称冲突".into());
        }
        let field = source(plan, base, &condition.field)?;
        let constraint = condition.input_constraint.as_deref();
        if let Some(rule) = constraint {
            crate::constraint::check(field, rule).map_err(|e| e.message)?;
        }
        // read_plan 已核对必填或可空条件只用本表等值。外键仅取本行的值。
        match (field.kind, condition.operator) {
            (FieldKind::Reference, Operator::Equal)
                if condition.field.via.is_none() && !field.nullable => {}
            (FieldKind::Boolean, Operator::Equal)
            | (FieldKind::Text, Operator::Equal | Operator::Includes) => {}
            _ => return Err("分页候选仅支持本表非空外键等值、布尔等值和文本筛选".into()),
        }
        let value = public_value(field, &currencies, constraint)?;
        filters.push(InputField {
            field: Field { name, value },
            optional: !condition.required,
        });
    }
    if !paths.is_empty() {
        return Err("批准范围含分页合同未声明的输入".into());
    }
    Ok(filters)
}

// page 已核实末项按本表主键排序。首显只接收这一项升序及同表直接正文。
fn ordered_list<'a>(base: &Model, query: &'a nowui_ir::Query) -> Option<super::ListColumns<'a>> {
    let [order] = query.order_by.as_slice() else {
        return None;
    };
    if order.direction != nowui_ir::Direction::Asc
        || !query.filters.is_empty()
        || query.projection.len() != 2
    {
        return None;
    }
    let (mut key, mut text) = (None, None);
    for column in &query.projection {
        let target = &column.field;
        if target.model != base.name || target.via.is_some() || column.masked.is_some() {
            return None;
        }
        let field = base
            .fields
            .iter()
            .find(|f| f.name == target.field && !f.nullable)?;
        match field.kind {
            FieldKind::PrimaryKey if field.name == order.field.field => {
                key = Some(column.name.as_str())
            }
            FieldKind::Text => text = Some((column.name.as_str(), field.max_length?)),
            _ => return None,
        }
    }
    let (text, max_length) = text?;
    Some(super::ListColumns {
        key: key?,
        text,
        max_length,
        default_page_size: query.page.default_page_size,
        max_items: query.page.max_page_size,
    })
}

pub(in crate::candidate) fn page<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    query: &'a nowui_ir::Query,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    let base = plan
        .models
        .iter()
        .find(|m| m.name == query.model && m.module_id == op.module_id)
        .ok_or("找不到分页所属模型")?;
    super::reject_conditional_keys(base)?;
    // read_plan 已逐组核对关联和条件。交付时还须核对每个参与模型的候选范围。
    for group in &query.exists {
        related_model(plan, base, &group.foreign_key.model)?;
    }
    let page = &query.page;
    if !(1..=100).contains(&page.max_page_size)
        || !(1..=page.max_page_size).contains(&page.default_page_size)
        || query.filters.len() > 62
        || !(1..=32).contains(&query.order_by.len())
    {
        return Err("分页约束超出执行范围".into());
    }
    let mut stable = false;
    for order in &query.order_by {
        let field = source(plan, base, &order.field)?;
        if field.nullable || field.kind == FieldKind::Boolean {
            return Err("无法核实分页排序字段".into());
        }
        stable = field.kind == FieldKind::PrimaryKey && order.field.via.is_none();
    }
    if !stable {
        return Err("分页须按当前行主键收尾".into());
    }
    let input = Input::Page(PageInput {
        min_page_index: 1,
        default_page_index: 1,
        max_page_index: MAX_SAFE_INTEGER,
        min_page_size: 1,
        default_page_size: page.default_page_size,
        max_page_size: page.max_page_size,
        max_offset: 100_000,
        fields: filters(plan, base, query, scope)?,
        ordered_list: ordered_list(base, query),
    });
    let output = Output::Page {
        name: "list",
        max_items: page.max_page_size,
        fields: approved_output(scope, |paths| {
            if !paths.remove("total") {
                return Err("分页批准范围缺少 total".into());
            }
            fields(&query.projection, "list", paths, |r| source(plan, base, r))
        })?,
        total: Field {
            name: "total",
            value: Value::Int64 {
                nullable: false,
                min: "0",
            },
        },
    };
    Ok(contract(op, Kind::Query, input, output))
}
