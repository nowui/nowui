//! 唯一命中、键集合和数量限制分别证明。数量上限不能充当唯一性证明。
pub mod unique;

use crate::{Catalog, Result, error, field, input, predicate, query, service};
use nowui_ir::{
    ApiPlan, Assignment, BoundedQuery, FieldKind, FieldRef, Model, OnMissing, Operation, ReadBound,
    ServiceCall, SourceSpan,
};

pub const MAX_ROWS: u32 = 100;

fn check_key_set(input: &str, min: u32, max: u32, span: &SourceSpan) -> Result<()> {
    if !crate::valid_name(input) {
        return Err(error(span, "主键数组须有合法的输入名"));
    }
    if !(1..=MAX_ROWS).contains(&max) || min > max {
        return Err(error(
            span,
            "主键数组上限须在 1 至 100 之间，且不得小于下限",
        ));
    }
    Ok(())
}

fn covers_list(required: u32, capacity: u32) -> bool {
    (required..=MAX_ROWS).contains(&capacity)
}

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
            check_key_set(&key.input, keys.min_items, max_items, &input.span)?;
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
    required_row: bool,
) -> Result<Option<u32>> {
    let required = match bound {
        ReadBound::One { .. } | ReadBound::UniqueOne { .. } => {
            let Some(input::Computed::Object { row, nullable }) = &result.computed else {
                return Err(error(&result.span, "one 须用 Field.object 声明单行响应"));
            };
            if row != selected {
                return Err(error(
                    &result.span,
                    "单行响应须引用 db.select 选择的同一份行声明",
                ));
            }
            if required_row && *nullable {
                return Err(error(
                    &result.span,
                    "必须命中时请用 Field.object 直接声明非空对象",
                ));
            }
            if !required_row && !nullable {
                return Err(error(&result.span, "允许未命中时须声明所选行的可空对象"));
            }
            return Ok(None);
        }
        ReadBound::KeySet { max_items, .. } | ReadBound::UniqueSet { max_items, .. } => *max_items,
        ReadBound::Limit { limit, .. } => *limit,
    };
    list_capacity(result, selected, required).map(Some)
}

fn check_positions(
    query: &BoundedQuery,
    declaration: &SourceSpan,
    execute: &SourceSpan,
    calls: &[ServiceCall],
) -> Result<()> {
    // 必须命中时共享判定已核对完整条件。其余查询也要核对唯一组的位置。
    if query.on_missing.is_some() && query.valid_on_missing(declaration, execute, calls) {
        return Ok(());
    }
    query
        .bound
        .check_unique_spans(declaration, execute)
        .map_err(|(span, reason)| error(span, reason))?;
    if let Some(missing) = &query.on_missing {
        crate::check_declared_error(&missing.code).map_err(|reason| {
            error(&missing.declaration_span, reason)
                .suggest("请在 errors 和 api.fail 中使用同一个未被框架保留的错误码。")
        })?;
        return Err(error(
            &missing.declaration_span,
            "仅根操作按完整主键或唯一组读取时可要求命中，请核对请求、响应和键组的声明位置及单行判空与返回顺序",
        ));
    }
    Ok(())
}

pub fn list_capacity(result: &input::Parameter, selected: &str, required: u32) -> Result<u32> {
    let array = result
        .array
        .as_ref()
        .ok_or_else(|| error(&result.span, "list 必须返回所选行类型的数组"))?;
    let capacity = array.max_items.unwrap_or(MAX_ROWS);
    if array.row != selected || array.min_items != 0 || !covers_list(required, capacity) {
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

fn check_projection_source(model: &Model, source: &FieldRef) -> Result<()> {
    if source.model != model.name || source.via.is_some() {
        return Err(error(&source.span, "有界读取只支持当前模型的直接投影"));
    }
    Ok(())
}

pub fn check_plan(plan: &ApiPlan, op: &Operation, query: &BoundedQuery) -> Result<()> {
    if query.on_missing.is_some() && crate::assembly::selected_group(&plan.assembly, op).is_none() {
        return Err(error(&op.span, "未命中错误须归属于已选用的原操作声明"));
    }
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
    // 先核对完整键和适用条件，避免把漏掉的条件误报为源码位置错误。
    check_positions(query, &op.span, &op.execute, &op.service_calls)?;
    if let ReadBound::KeySet {
        key,
        min_items,
        max_items,
    } = &query.bound
    {
        check_key_set(&key.input, *min_items, *max_items, &key.input_span)?;
        if !query
            .result_max_items
            .is_some_and(|n| covers_list(*max_items, n))
        {
            return Err(error(
                &query.result_span,
                "主键集合结果容量须覆盖全部请求项且不能超过 100",
            ));
        }
    }
    if let ReadBound::One { key } = &query.bound
        && (!crate::valid_name(&key.input) || query.result_max_items.is_some())
    {
        return Err(error(
            &key.span,
            "主键单行读取需要具名输入且不能声明数组容量",
        ));
    }
    check_result_name(&query.result, &query.result_span)?;
    query::check_projection(&query.projection, &query.result, &op.execute, |source| {
        check_projection_source(model, source)?;
        field(model, &source.field, &source.span)
    })?;
    check_order(model, query, &op.span, &op.execute, &op.service_calls)
}

impl input::OnMissing {
    pub fn bind(&self, response: &input::Parameter) -> OnMissing {
        OnMissing {
            code: self.code.clone(),
            declaration_span: self.declaration_span.clone(),
            response_span: response.span.clone(),
            binding_span: self.binding_span.clone(),
            test_span: self.test_span.clone(),
            fail_span: self.fail_span.clone(),
        }
    }
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::BoundedQuery,
) -> Result<BoundedQuery> {
    let model = catalog.model(&q.model, &op.execute)?;
    let bound = check_bound(catalog, op, model, &q.bound)?;
    let result = result_field(catalog, &q.response, &q.result, &q.result_span)?;
    let result_max_items = result_capacity(result, &q.selected, &bound, q.on_missing.is_some())?;
    let row = catalog.contract(&q.selected, "Response", &op.execute)?;
    let projection = query::projection(catalog, model, row, &q.result)?;
    for term in &projection {
        check_projection_source(model, &term.field)?;
    }
    let query = BoundedQuery {
        model: model.name.clone(),
        projection,
        order_by: query::order_terms(model, &q.order_by)?,
        bound,
        result: q.result.clone(),
        result_span: q.result_span.clone(),
        result_max_items,
        on_missing: q
            .on_missing
            .as_ref()
            .map(|missing| Box::new(missing.bind(result))),
    };
    check_positions(&query, &op.span, &op.execute, &op.service_calls)?;
    check_order(model, &query, &op.span, &op.execute, &op.service_calls)?;
    Ok(query)
}
