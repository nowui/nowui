use nowui_ir::{
    Field, FieldKind, FieldRef, Filter, Model, Operator, OrderBy, Page, Projection, Query,
};
use std::collections::HashSet;

use crate::{Catalog, Result, error, field, input, predicate};

/// 投影、筛选和排序逐次校验。同名外键不能跨模型借用。
fn resolve<'a>(
    catalog: &'a Catalog,
    base: &Model,
    source: &input::Column,
) -> Result<(&'a Field, FieldRef)> {
    let target = catalog.model(&source.model, &source.span)?;
    match (&source.via_model, &source.via) {
        (None, None) if base.id == target.id => {}
        (Some(owner), Some(key)) if owner == &base.name => {
            let reference = field(base, key, &source.span)?;
            if reference.kind != FieldKind::Reference
                || reference.references.as_ref() != Some(&target.name)
            {
                return Err(error(&source.span, "关联键未指向目标字段所属的模型"));
            }
        }
        _ => return Err(error(&source.span, "跨模型读取必须沿当前查询模型的外键")),
    }
    let definition = field(target, &source.field, &source.span)?;
    let reference = FieldRef {
        model: target.name.clone(),
        field: definition.name.clone(),
        via: source.via.clone(),
        span: source.span.clone(),
    };
    Ok((definition, reference))
}

/// 同一行可以有多种币种。既要核对币种字段的永久身份，也要经过同一外键角色。
pub fn check_currencies(catalog: &Catalog, projection: &[Projection]) -> Result<()> {
    let mut currencies = HashSet::new();
    let mut amounts = Vec::new();
    for output in projection {
        let source = &output.field;
        let model = catalog.model(&source.model, &source.span)?;
        let definition = field(model, &source.field, &source.span)?;
        if definition.kind == FieldKind::Currency {
            currencies.insert((&definition.id, &source.via));
        }
        if let Some(currency) = definition
            .decimal
            .as_ref()
            .and_then(|s| s.currency.as_ref())
        {
            amounts.push((currency, source));
        }
    }
    for (currency, source) in amounts {
        if !currencies.contains(&(&currency.field_id, &source.via)) {
            return Err(error(&source.span, "金额投影缺少同一行、同一关联角色的原币种字段")
                .suggest("请将金额声明中 currency 对应的字段沿相同来源加入本行投影。可以使用不同的公开别名。"));
        }
    }
    Ok(())
}

pub fn projection(
    catalog: &Catalog,
    model: &Model,
    response: &input::Contract,
) -> Result<Vec<Projection>> {
    if response.fields.len() > 32 {
        return Err(error(&response.span, "当前执行目标最多支持 32 个投影字段"));
    }
    let mut projection = Vec::new();
    for output in &response.fields {
        if output.name.len() > 63 {
            return Err(error(&output.span, "投影名称不能超过 63 字节"));
        }
        let column = output
            .source
            .as_ref()
            .ok_or_else(|| error(&output.span, "投影必须直接来自已声明字段"))?;
        if output.optional {
            return Err(error(&output.span, "投影不能省略字段"));
        }
        let (_, field) = resolve(catalog, model, column)?;
        projection.push(Projection {
            name: output.name.clone(),
            field,
            span: output.span.clone(),
        });
    }
    if projection.is_empty() {
        return Err(error(&response.span, "读取投影不能为空"));
    }
    check_currencies(catalog, &projection)?;
    Ok(projection)
}

pub fn check_order_field(field: &Field, span: &nowui_ir::SourceSpan) -> Result<()> {
    if matches!(field.kind, FieldKind::Decimal | FieldKind::Currency) {
        return Err(error(span, "当前不支持按小数或币种排序"));
    }
    if field.nullable || field.kind == FieldKind::Boolean {
        return Err(error(span, "当前排序仅支持非空文本、键或数值"));
    }
    Ok(())
}

pub fn stable_order(
    catalog: &Catalog,
    model: &Model,
    terms: &[input::OrderBy],
    site: &nowui_ir::SourceSpan,
) -> Result<Vec<OrderBy>> {
    let mut order_by = Vec::new();
    for order in terms {
        let (definition, field) = resolve(catalog, model, &order.field)?;
        check_order_field(definition, &field.span)?;
        order_by.push(OrderBy {
            field,
            direction: order.direction,
            span: order.span.clone(),
        });
    }
    let last = order_by
        .last()
        .ok_or_else(|| error(site, "读取需要稳定排序"))?;
    if last.field.via.is_some()
        || field(model, &last.field.field, &last.span)?.kind != FieldKind::PrimaryKey
    {
        return Err(error(&last.span, "排序的最后一项必须是当前模型主键"));
    }
    Ok(order_by)
}

fn filters(
    catalog: &Catalog,
    model: &Model,
    request: &input::Contract,
    query: &input::Query,
) -> Result<Vec<Filter>> {
    if request.fields.len() > 62 {
        return Err(error(
            &request.span,
            "分页请求包含页码和页长在内最多支持 64 个字段",
        ));
    }
    let mut filters = Vec::new();
    let mut used = HashSet::new();
    for condition in &query.filters {
        let (definition, field) = resolve(catalog, model, &condition.field)?;
        if matches!(definition.kind, FieldKind::Decimal | FieldKind::Currency) {
            return Err(error(&field.span, "当前不支持用小数或币种字段筛选"));
        }
        let parameter = request.parameter(&condition.input, &condition.input_span)?;
        let input_constraint =
            parameter.check_source(definition, &field.model, true, &condition.input_span)?;
        if !used.insert(&parameter.name)
            || matches!(parameter.name.as_str(), "pageIndex" | "pageSize" | "cursor")
        {
            return Err(error(
                &condition.input_span,
                "筛选参数重复或占用了公共分页字段",
            ));
        }
        if definition.nullable
            || (condition.operator == Operator::Includes && definition.kind != FieldKind::Text)
        {
            return Err(error(
                &condition.field.span,
                "当前筛选需要非空字段，includes 只支持文本",
            ));
        }
        filters.push(Filter {
            input: parameter.name.clone(),
            input_span: condition.input_span.clone(),
            input_constraint,
            field,
            operator: condition.operator,
            span: condition.span.clone(),
        });
    }
    request.check_used(&used)?;
    Ok(filters)
}

pub fn compile(catalog: &Catalog, op: &input::Operation, query: &input::Query) -> Result<Query> {
    let model = catalog.model(&query.model, &op.execute)?;
    let (filters, options) = match (&op.request, &query.inline_page) {
        (Some(name), None) => {
            let request = catalog.contract(name, "Request.page", &op.span)?;
            let options = request
                .page
                .as_ref()
                .ok_or_else(|| error(&request.span, "缺少分页声明"))?;
            (filters(catalog, model, request, query)?, options)
        }
        (None, Some(options)) if query.filters.is_empty() => (Vec::new(), options),
        _ => {
            return Err(error(
                &op.span,
                "分页无筛选时请直接使用 Request.page({})，有筛选时请使用具名请求类",
            ));
        }
    };
    let page = Page {
        default_page_size: options.default_page_size.unwrap_or(20),
        max_page_size: options.max_page_size.unwrap_or(100),
        span: op.execute.clone(),
    };
    if !(1..=100).contains(&page.max_page_size)
        || !(1..=page.max_page_size).contains(&page.default_page_size)
    {
        return Err(error(&options.span, "页长须满足 1 ≤ 默认值 ≤ 上限 ≤ 100")
            .suggest("上限低于 20 时，请在同一处给出不超过上限的 defaultPageSize。"));
    }
    if query.selected != query.response {
        return Err(error(
            &op.execute,
            "db.select 与 Response.page 必须引用同一份行声明",
        ));
    }
    let response = catalog.contract(&query.response, "Response", &op.span)?;
    let projection = projection(catalog, model, response)?;

    // 先为可选筛选预留位置，再按调用顺序计算必需条件。不能把同一行的条件拆开。
    let mut count = filters.len();
    for group in &query.exists {
        let child = catalog.model(&group.foreign_key.model, &group.foreign_key.span)?;
        predicate::relation(
            model,
            child,
            &group.foreign_key,
            &group.conditions,
            &group.span,
        )?;
        count += group.conditions.len();
        if count > 64 {
            return Err(error(
                &group.span,
                "分页筛选和关联存在条件合计最多支持 64 项",
            ));
        }
    }
    if let Some(extra) = query.order_by.get(32) {
        return Err(error(&extra.span, "分页排序最多支持 32 项"));
    }
    let order_by = stable_order(catalog, model, &query.order_by, &op.execute)?;
    Ok(Query {
        model: model.name.clone(),
        projection,
        filters,
        exists: query.exists.clone(),
        order_by,
        page,
    })
}
