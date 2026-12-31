//! 唯一命中、键集合和数量限制分别证明。数量上限不能充当唯一性证明。
pub mod unique;

use crate::{Catalog, Result, error, field, input, query};
use nowui_ir::{Assignment, BoundedQuery, FieldKind, Model, ReadBound, SourceSpan};

pub const MAX_ROWS: u32 = 100;

fn request_key<'a>(request: &'a input::Contract, key: &Assignment) -> Result<&'a input::Parameter> {
    crate::constraint::check_key(key)?;
    let parameter = request.parameter(&key.input, &key.input_span)?;
    if request.fields.len() != 1 || parameter.optional {
        return Err(error(&request.span, "按键读取只接受一个必填的键或键集合"));
    }
    Ok(parameter)
}

fn check_bound(
    catalog: &Catalog,
    op: &input::Operation,
    model: &Model,
    source: &input::ReadBound,
) -> Result<ReadBound> {
    match source {
        input::ReadBound::One(query) => {
            let request = catalog.contract(op.request()?, "Request", &op.span)?;
            if let [term] = query.keys.as_slice()
                && query.predicate.is_none()
                && let column = field(model, &term.field, &term.field_span)?
                && column.kind == FieldKind::PrimaryKey
            {
                let key = Assignment {
                    field: term.field.clone(),
                    input: term.input.clone(),
                    input_span: term.input_span.clone(),
                    input_constraint: None,
                    span: term.span.clone(),
                };
                let input = request_key(request, &key)?;
                input.check_source(column, &model.name, false, &key.input_span)?;
                return Ok(ReadBound::One { key });
            }
            unique::compile(model, request, query)
        }
        input::ReadBound::UniqueSet(set) => {
            let request = catalog.contract(op.request()?, "Request", &op.span)?;
            unique::compile_set(catalog, model, request, set)
        }
        input::ReadBound::KeySet { key } => {
            if field(model, &key.field, &key.span)?.kind != FieldKind::PrimaryKey {
                return Err(error(&key.span, "有界键集合须按查询模型的完整主键匹配"));
            }
            let request = catalog.contract(op.request()?, "Request", &op.span)?;
            let input = request_key(request, key)?;
            let keys = input
                .keys
                .as_ref()
                .ok_or_else(|| error(&input.span, "需要直接使用主键字段声明的数组"))?;
            let column = &keys.column;
            if column.model != model.name || column.field != key.field || column.via.is_some() {
                return Err(error(
                    &column.span,
                    "输入集合的元素必须是当前查询模型的同一主键",
                ));
            }
            let max_items = keys.max_items.unwrap_or(MAX_ROWS);
            if max_items == 0 || max_items > MAX_ROWS || keys.min_items > max_items {
                return Err(error(
                    &input.span,
                    "主键数组上限须在 1 至 100 之间，且不得小于下限",
                ));
            }
            Ok(ReadBound::KeySet {
                key: key.clone(),
                min_items: keys.min_items,
                max_items,
            })
        }
        input::ReadBound::Limit { limit, span } => {
            if op.request.is_some() || !(1..=MAX_ROWS).contains(limit) {
                return Err(error(
                    span,
                    "全局限量查询须省略请求声明，limit 为 1 至 100 的常量",
                ));
            }
            Ok(ReadBound::Limit {
                limit: *limit,
                span: span.clone(),
            })
        }
    }
}

fn check_result_name(name: &str, span: &SourceSpan) -> Result<()> {
    if !crate::valid_name(name) {
        return Err(error(span, "结果字段名须为 1 至 63 字节且不含空字符"));
    }
    Ok(())
}

pub fn result_field<'a>(
    catalog: &'a Catalog,
    response: &str,
    name: &str,
    span: &SourceSpan,
) -> Result<&'a input::Parameter> {
    let response = catalog.contract(response, "Response", span)?;
    let result = response.parameter(name, span)?;
    check_result_name(name, &result.span)?;
    if response.fields.len() != 1 || result.optional {
        return Err(error(&response.span, "只交付一个必填的结果字段"));
    }
    Ok(result)
}

fn result_capacity(
    result: &input::Parameter,
    selected: &str,
    bound: &ReadBound,
) -> Result<Option<u32>> {
    let required = match bound {
        ReadBound::One { .. } | ReadBound::UniqueOne { .. } => {
            if !matches!(&result.computed, Some(input::Computed::NullableObject { row }) if row == selected)
            {
                return Err(error(&result.span, "one 必须返回所选行类型的可空对象"));
            }
            return Ok(None);
        }
        ReadBound::KeySet { max_items, .. } | ReadBound::UniqueSet { max_items, .. } => *max_items,
        ReadBound::Limit { limit, .. } => *limit,
    };
    list_capacity(result, selected, required).map(Some)
}

pub fn list_capacity(result: &input::Parameter, selected: &str, required: u32) -> Result<u32> {
    let array = result
        .array
        .as_ref()
        .ok_or_else(|| error(&result.span, "list 必须返回所选行类型的数组"))?;
    let capacity = array.max_items.unwrap_or(MAX_ROWS);
    if array.row != selected || array.min_items != 0 || !(required..=MAX_ROWS).contains(&capacity) {
        return Err(error(
            &result.span,
            "列表必须与投影同源，允许空集并能容纳声明上限内的全部结果",
        ));
    }
    Ok(capacity)
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::BoundedQuery,
) -> Result<BoundedQuery> {
    let model = catalog.model(&q.model, &op.execute)?;
    let bound = check_bound(catalog, op, model, &q.bound)?;
    let order_by = match bound {
        ReadBound::One { .. } | ReadBound::UniqueOne { .. } => {
            if let Some(order) = q.order_by.first() {
                return Err(error(&order.span, "one 只按完整键直接读取，不能附加排序"));
            }
            vec![]
        }
        ReadBound::KeySet { .. } if q.order_by.is_empty() => vec![],
        _ => query::stable_order(catalog, model, &q.order_by, &op.execute)?,
    };
    if matches!(bound, ReadBound::UniqueSet { .. }) {
        unique::check_set_order(model, &order_by, &op.execute)?;
    }
    let result = result_field(catalog, &q.response, &q.result, &q.result_span)?;
    let result_max_items = result_capacity(result, &q.selected, &bound)?;
    let row = catalog.contract(&q.selected, "Response", &op.execute)?;
    let projection = query::projection(catalog, model, row)?;
    for term in projection
        .iter()
        .map(|p| &p.field)
        .chain(order_by.iter().map(|o| &o.field))
    {
        if term.via.is_some() {
            return Err(error(&term.span, "有界读取只支持当前模型的直接投影和排序"));
        }
    }
    Ok(BoundedQuery {
        model: model.name.clone(),
        projection,
        order_by,
        bound,
        result: q.result.clone(),
        result_span: q.result_span.clone(),
        result_max_items,
    })
}
