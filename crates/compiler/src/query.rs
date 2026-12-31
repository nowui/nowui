use nowui_ir::{
    Field, FieldKind, FieldRef, Filter, Model, Operation, Operator, OrderBy, Page, Projection,
    Query, SourceSpan,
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
    let owner = source.via.as_ref().map(|_| &base.name);
    if source.via_model.as_ref() != owner {
        return Err(error(&source.span, "跨模型读取必须沿当前查询模型的外键"));
    }
    let reference = FieldRef {
        model: target.name.clone(),
        field: source.field.clone(),
        via: source.via.clone(),
        span: source.span.clone(),
    };
    Ok((resolve_field(base, target, &reference)?, reference))
}

fn resolve_field<'a>(base: &Model, target: &'a Model, source: &FieldRef) -> Result<&'a Field> {
    if let Some(key) = &source.via {
        let reference = field(base, key, &source.span)?;
        if reference.kind != FieldKind::Reference
            || reference.references.as_ref() != Some(&target.name)
        {
            return Err(error(&source.span, "关联键未指向目标字段所属的模型"));
        }
    } else if base.id != target.id {
        return Err(error(&source.span, "跨模型读取必须沿当前查询模型的外键"));
    }
    field(target, &source.field, &source.span)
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

fn check_filter(base: &Model, filter: &Filter, column: &Field) -> Result<()> {
    let source = &filter.field;
    if matches!(column.kind, FieldKind::Decimal | FieldKind::Currency) {
        return Err(error(&source.span, "当前不支持用小数或币种字段筛选"));
    }
    if let Some(key) = &source.via
        && field(base, key, &source.span)?.nullable
    {
        return Err(error(&source.span, "当前不支持沿可空外键筛选"));
    }
    if (filter.required || column.nullable)
        && (filter.operator != Operator::Equal || source.via.is_some())
    {
        return Err(error(
            &source.span,
            "必填或可空筛选只支持当前模型直接字段的严格等值",
        ));
    }
    if filter.operator == Operator::Includes && column.kind != FieldKind::Text {
        return Err(error(&source.span, "includes 只支持非空文本"));
    }
    Ok(())
}

fn check_input<'a>(
    used: &mut HashSet<&'a String>,
    name: &'a String,
    span: &SourceSpan,
) -> Result<()> {
    if !crate::valid_name(name)
        || !used.insert(name)
        || matches!(name.as_str(), "pageIndex" | "pageSize" | "cursor")
    {
        return Err(error(span, "筛选参数名称不合法、重复或占用了公共分页字段"));
    }
    Ok(())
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
        let parameter = request.parameter(&condition.input, &condition.input_span)?;
        if parameter.optional == condition.required {
            return Err(error(
                &condition.span,
                "必填输入须使用 where，可选输入须使用 wherePresent",
            ));
        }
        let input_constraint = parameter.check_source(
            definition,
            &field.model,
            !condition.required,
            &condition.input_span,
        )?;
        check_input(&mut used, &parameter.name, &condition.input_span)?;
        let filter = Filter {
            input: parameter.name.clone(),
            input_span: condition.input_span.clone(),
            required: condition.required,
            input_constraint,
            field,
            operator: condition.operator,
            span: condition.span.clone(),
        };
        check_filter(model, &filter, definition)?;
        filters.push(filter);
    }
    request.check_used(&used)?;
    Ok(filters)
}

fn check_page(page: &Page, span: &SourceSpan) -> Result<()> {
    if !(1..=100).contains(&page.max_page_size)
        || !(1..=page.max_page_size).contains(&page.default_page_size)
    {
        return Err(error(span, "页长须满足 1 ≤ 默认值 ≤ 上限 ≤ 100")
            .suggest("上限低于 20 时，请在同一处给出不超过上限的 defaultPageSize。"));
    }
    Ok(())
}

// where 先读行字段再读请求，wherePresent 先取请求输入。位置也要与这两种语义一致。
fn check_positions(query: &Query) -> Result<()> {
    let page = &query.page.span;
    let mut end = 0;
    for filter in &query.filters {
        let site = &filter.span;
        let (first, second) = if filter.required {
            (&filter.field.span, &filter.input_span)
        } else {
            (&filter.input_span, &filter.field.span)
        };
        if [site, first, second]
            .iter()
            .any(|s| s.file != page.file || s.start >= s.end)
            || end > site.start
            || site.end > first.start
            || first.end > second.start
            || second.end > page.start
        {
            return Err(error(
                site,
                "分页筛选的调用、输入和原列位置与 where 或 wherePresent 不符",
            ));
        }
        end = second.end;
    }
    Ok(())
}

pub fn check_plan<'a>(
    op: &Operation,
    query: &Query,
    model: impl Fn(&str) -> Option<&'a Model>,
) -> Result<()> {
    let base = model(&query.model).ok_or_else(|| error(&op.span, "找不到本模块的分页模型"))?;
    if !op.service_calls.is_empty()
        || query.page.span != op.execute
        || op.span.file != op.execute.file
    {
        return Err(error(&op.execute, "分页须由根操作直接执行"));
    }
    check_page(&query.page, &op.execute)?;
    if let Some(extra) = query.filters.get(62) {
        return Err(error(
            &extra.span,
            "分页请求包含页码和页长在内最多支持 64 个字段",
        ));
    }
    let mut used = HashSet::new();
    for filter in &query.filters {
        check_input(&mut used, &filter.input, &filter.input_span)?;
        let source = &filter.field;
        let target = model(&source.model)
            .ok_or_else(|| error(&source.span, "分页筛选目标须属于当前模块"))?;
        check_filter(base, filter, resolve_field(base, target, source)?)?;
    }
    check_positions(query)?;
    predicate::check_exists(base, query.filters.len(), &query.exists, |key| {
        model(&key.model).ok_or_else(|| error(&key.span, "找不到同一模块内的子模型"))
    })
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
    check_page(&page, &options.span)?;
    if query.selected != query.response {
        return Err(error(
            &op.execute,
            "db.select 与 Response.page 必须引用同一份行声明",
        ));
    }
    let response = catalog.contract(&query.response, "Response", &op.span)?;
    let projection = projection(catalog, model, response)?;

    predicate::check_exists(model, filters.len(), &query.exists, |key| {
        catalog.model(&key.model, &key.span)
    })?;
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
