//! 唯一命中、键集合和数量限制分别证明。数量上限不能充当唯一性证明。
pub mod unique;

use crate::{Catalog, Result, error, field, input, predicate, query, service};
use nowui_ir::{
    ApiPlan, Assignment, BoundedQuery, FieldKind, Model, Operation, ReadBound, ServiceCall,
    SourceSpan,
};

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

fn check_order(
    model: &Model,
    query: &BoundedQuery,
    declaration: &SourceSpan,
    execute: &SourceSpan,
    calls: &[ServiceCall],
) -> Result<()> {
    let terms = &query.order_by;
    let start = calls.last().map_or(declaration, |call| &call.declaration);
    let (condition, end) = match &query.bound {
        ReadBound::One { .. } | ReadBound::UniqueOne { .. } => {
            if let Some(order) = terms.first() {
                return Err(error(&order.span, "one 只按完整键直接读取，不能附加排序"));
            }
            return Ok(());
        }
        ReadBound::UniqueSet { where_span, .. } => {
            unique::check_set_order(model, terms, execute)?;
            (Some(where_span), execute)
        }
        ReadBound::KeySet { .. } if terms.is_empty() => return Ok(()),
        ReadBound::KeySet { key, .. } => {
            if key.input_span.file != key.span.file
                || key.input_span.start < key.span.start
                || key.input_span.start >= key.input_span.end
                || key.input_span.end > key.span.end
            {
                return Err(error(&key.input_span, "主键集合输入须位于本次匹配条件内"));
            }
            (Some(&key.span), execute)
        }
        ReadBound::Limit { span, .. } => {
            if span.file != execute.file
                || span.start >= span.end
                || span.end > execute.start
                || execute.start >= execute.end
            {
                return Err(error(span, "limit 参数位置须在同一次 list 执行之前"));
            }
            (None, span)
        }
    };
    if let (Some(condition), Some(first)) = (condition, terms.first())
        && (condition.file != execute.file
            || condition.start < start.end
            || condition.end > first.span.start)
    {
        return Err(error(&first.span, "排序位置须在集合匹配条件之后"));
    }
    query::check_stable_order(terms, start, end, |source| {
        let column = predicate::direct(model, source)?;
        if column.nullable && !calls.is_empty() {
            return Err(error(&source.span, "服务转调仅支持按非空字段排序"));
        }
        Ok(column)
    })
}

pub fn check_plan(plan: &ApiPlan, op: &Operation, query: &BoundedQuery) -> Result<()> {
    let provider = service::provider(
        &plan.assembly,
        &op.module_id,
        &op.span,
        &op.execute,
        &op.service_calls,
    )?;
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == provider && m.name == query.model)
        .ok_or_else(|| error(&op.execute, "查询模型来源与实际提供方不符"))?;
    if !op.service_calls.is_empty() && !matches!(query.bound, ReadBound::KeySet { .. }) {
        return Err(error(&op.execute, "服务转调只支持按主键集合读取"));
    }
    match &query.bound {
        ReadBound::One { key } | ReadBound::KeySet { key, .. } => {
            crate::constraint::check_key(key)?;
            if field(model, &key.field, &key.span)?.kind != FieldKind::PrimaryKey {
                return Err(error(&key.span, "主键读取必须匹配本模型的完整主键"));
            }
        }
        ReadBound::UniqueOne { .. } | ReadBound::UniqueSet { .. } => {
            unique::check_plan(model, op, query)?;
        }
        ReadBound::Limit { .. } => {}
    }
    for item in &query.projection {
        let source = &item.field;
        query::check_value_use(predicate::direct(model, source)?, &source.span)?;
    }
    check_order(model, query, &op.span, &op.execute, &op.service_calls)
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::BoundedQuery,
) -> Result<BoundedQuery> {
    let model = catalog.model(&q.model, &op.execute)?;
    let bound = check_bound(catalog, op, model, &q.bound)?;
    let result = result_field(catalog, &q.response, &q.result, &q.result_span)?;
    let result_max_items = result_capacity(result, &q.selected, &bound)?;
    let row = catalog.contract(&q.selected, "Response", &op.execute)?;
    let projection = query::projection(catalog, model, row)?;
    for term in &projection {
        if term.field.via.is_some() {
            return Err(error(&term.field.span, "有界读取只支持当前模型的直接投影"));
        }
    }
    let query = BoundedQuery {
        model: model.name.clone(),
        projection,
        order_by: query::order_terms(model, &q.order_by)?,
        bound,
        result: q.result.clone(),
        result_span: q.result_span.clone(),
        result_max_items,
    };
    check_order(model, &query, &op.span, &op.execute, &op.service_calls)?;
    Ok(query)
}
