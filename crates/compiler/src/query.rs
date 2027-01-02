use nowui_ir::{
    Field, FieldKind, FieldRef, Filter, Model, Operation, Operator, OrderBy, Page, Projection,
    Query, SourceSpan,
};
use std::collections::HashSet;

use crate::{Catalog, Result, error, field, input, predicate};

/// 先核对关联角色，防止借用其他模型的同名外键。
fn reference(base: &Model, source: &input::Column) -> Result<FieldRef> {
    let owner = source.via.as_ref().map(|_| &base.name);
    if source.via_model.as_ref() != owner {
        return Err(error(&source.span, "跨模型读取必须沿当前查询模型的外键"));
    }
    Ok(FieldRef {
        model: source.model.clone(),
        field: source.field.clone(),
        via: source.via.clone(),
        span: source.span.clone(),
    })
}

fn resolve<'a>(
    catalog: &'a Catalog,
    base: &Model,
    source: &input::Column,
) -> Result<(&'a Field, FieldRef)> {
    let target = catalog.model(&source.model, &source.span)?;
    let reference = reference(base, source)?;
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

// 可空外键目前只用作分页展示的关联路径，不把它当作普通 UUID 列使用。
pub fn check_value_use(column: &Field, span: &SourceSpan) -> Result<()> {
    if column.kind == FieldKind::Reference && column.nullable {
        return Err(error(span, "可空外键当前只支持通过 Field.via 关联展示"));
    }
    Ok(())
}

/// 源码编译和重读都要先解析实际列。金额与币种还必须沿同一外键角色。
pub fn check_projection<'a>(
    projection: &[Projection],
    result_name: &str,
    span: &SourceSpan,
    resolve: impl Fn(&FieldRef) -> Result<&'a Field>,
) -> Result<()> {
    if !(1..=32).contains(&projection.len()) {
        return Err(error(span, "读取需要 1 至 32 个投影字段"));
    }
    let mut names = HashSet::new();
    let mut currencies = HashSet::new();
    let mut amounts = Vec::new();
    for output in projection {
        if !crate::valid_name(&output.name) || !names.insert(&output.name) {
            return Err(error(&output.span, "投影名称须为 1 至 63 字节且不能重复"));
        }
        let source = &output.field;
        let definition = resolve(source)?;
        check_value_use(definition, &source.span)?;
        if definition.kind == FieldKind::Currency {
            currencies.insert((&definition.id, &source.via));
        }
        if let Some(currency) = definition
            .decimal
            .as_ref()
            .and_then(|s| s.currency.as_ref())
        {
            amounts.push((currency, output));
        }
    }
    for (currency, output) in amounts {
        let source = &output.field;
        if !currencies.contains(&(&currency.field_id, &source.via)) {
            let message = format!(
                "金额 {}.{} 缺少原币种投影，原币种字段须来自同一行、同一关联角色",
                result_name, output.name
            );
            return Err(error(&source.span, message)
                .suggest("请将金额声明中 currency 对应的字段沿相同来源加入本行投影。可以使用不同的公开别名。"));
        }
    }
    Ok(())
}

pub fn projection(
    catalog: &Catalog,
    model: &Model,
    response: &input::Contract,
    result_name: &str,
) -> Result<Vec<Projection>> {
    if response.fields.len() > 32 {
        return Err(error(&response.span, "当前执行目标最多支持 32 个投影字段"));
    }
    let mut projection = Vec::new();
    for output in &response.fields {
        let (column, masked) = match (&output.source, &output.computed) {
            (Some(column), None) => (column, None),
            (None, Some(input::Computed::Masked { column, masked })) => {
                (column, Some(masked.clone()))
            }
            _ => return Err(error(&output.span, "投影必须直接来自已声明字段")),
        };
        if output.optional {
            return Err(error(&output.span, "投影不能省略字段"));
        }
        projection.push(Projection {
            masked,
            name: output.name.clone(),
            field: reference(model, column)?,
            span: output.span.clone(),
        });
    }
    check_projection(&projection, result_name, &response.span, |source| {
        let target = catalog.model(&source.model, &source.span)?;
        resolve_field(model, target, source)
    })?;
    Ok(projection)
}

pub fn check_order_type(field: &Field, span: &SourceSpan) -> Result<()> {
    check_value_use(field, span)?;
    if matches!(field.kind, FieldKind::Decimal | FieldKind::Currency) {
        return Err(error(span, "当前不支持按小数或币种排序"));
    }
    if field.kind == FieldKind::Boolean {
        return Err(error(span, "当前不支持按布尔字段排序"));
    }
    Ok(())
}

pub fn order_terms(model: &Model, terms: &[input::OrderBy]) -> Result<Vec<OrderBy>> {
    terms
        .iter()
        .map(|term| {
            Ok(OrderBy {
                field: reference(model, &term.field)?,
                direction: term.direction,
                span: term.span.clone(),
            })
        })
        .collect()
}

/// 普通分页与有界列表都按声明次序排序，升降序均将空值置后，最后按本表主键打破并列。
pub fn check_stable_order<'a>(
    terms: &[OrderBy],
    declaration: &SourceSpan,
    execute: &SourceSpan,
    resolve: impl Fn(&FieldRef) -> Result<&'a Field>,
) -> Result<()> {
    if let Some(extra) = terms.get(32) {
        return Err(error(&extra.span, "排序最多支持 32 项"));
    }
    if let Some(site) = nowui_ir::invalid_order_span(terms, declaration, execute) {
        return Err(error(site, "排序调用与字段位置须依次位于声明和执行点之间"));
    }
    let mut stable = false;
    for term in terms {
        let field = resolve(&term.field)?;
        check_order_type(field, &term.field.span)?;
        stable = term.field.via.is_none() && field.kind == FieldKind::PrimaryKey;
    }
    let last = terms
        .last()
        .ok_or_else(|| error(execute, "读取需要稳定排序"))?;
    if !stable {
        return Err(error(&last.span, "排序的最后一项必须是当前模型主键"));
    }
    Ok(())
}

fn check_page_order<'a>(
    base: &Model,
    query: &Query,
    declaration: &SourceSpan,
    model: impl Fn(&str) -> Option<&'a Model>,
) -> Result<()> {
    check_stable_order(&query.order_by, declaration, &query.page.span, |source| {
        let target = model(&source.model)
            .ok_or_else(|| error(&source.span, "分页排序目标须属于当前模块"))?;
        let column = resolve_field(base, target, source)?;
        if let Some(key) = &source.via
            && (column.nullable || field(base, key, &source.span)?.nullable)
        {
            return Err(error(&source.span, "关联排序要求外键和目标字段均非空"));
        }
        Ok(column)
    })?;
    if let Some(site) = query.invalid_filter_span(declaration) {
        return Err(error(
            site,
            "where、wherePresent 或 whereExists 的位置不符，别名须在筛选之前，筛选须在排序之前",
        ));
    }
    Ok(())
}

fn check_filter(base: &Model, filter: &Filter, column: &Field) -> Result<()> {
    let source = &filter.field;
    check_value_use(column, &source.span)?;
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

fn filter_constraint(
    request: &input::Contract,
    condition: &input::Filter,
    column: &Field,
    protected: &mut Vec<nowui_ir::ProtectedInput>,
) -> Result<Option<Box<nowui_ir::InputConstraint>>> {
    let source = condition
        .input_alias
        .as_ref()
        .map_or(&condition.input_span, |a| &a.source_span);
    let parameter = request.parameter(&condition.input, source)?;
    if parameter.optional == condition.required {
        if condition.input_alias.is_some() {
            return Err(error(source, "wherePresent 的别名须直接来自可选请求字段")
                .suggest("请核对别名读取的原字段。必填字段请在 where 中直接比较。"));
        }
        return Err(error(
            &condition.span,
            "必填输入须使用 where，可选输入须使用 wherePresent",
        ));
    }
    let rule =
        parameter.check_source(column, &condition.field.model, !condition.required, source)?;
    parameter.record_protection(column, protected)?;
    Ok(rule)
}

fn filters(
    catalog: &Catalog,
    model: &Model,
    request: &input::Contract,
    query: &input::Query,
    protected: &mut Vec<nowui_ir::ProtectedInput>,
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
        let input_constraint = filter_constraint(request, condition, definition, protected)
            .map_err(|mut diagnostic| {
                if condition.input_alias.is_some() {
                    let mut usage = error(&condition.input_span, "wherePresent 在此使用该别名")
                        .suggest("核对筛选条件与别名读取的原请求字段。");
                    usage.severity = "message".into();
                    diagnostic.related.push(*usage);
                }
                diagnostic
            })?;
        check_input(&mut used, &condition.input, &condition.input_span)?;
        let filter = Filter {
            input: condition.input.clone(),
            input_span: condition.input_span.clone(),
            input_alias: condition.input_alias.clone(),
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
    let suggestion = if !(1..=100).contains(&page.max_page_size) {
        "请将 maxPageSize 设为 1 至 100 的整数。"
    } else if !(1..=page.max_page_size).contains(&page.default_page_size) {
        "请将 defaultPageSize 设为不超过 maxPageSize 的正整数，省略时默认为 20。"
    } else {
        return Ok(());
    };
    Err(error(span, "页长须满足 1 ≤ 默认值 ≤ 上限 ≤ 100").suggest(suggestion))
}

pub(super) fn compile_page(options: &input::PageOptions, execute: &SourceSpan) -> Result<Page> {
    let page = Page {
        default_page_size: options.default_page_size.unwrap_or(20),
        max_page_size: options.max_page_size.unwrap_or(100),
        span: execute.clone(),
    };
    check_page(&page, &options.span)?;
    Ok(page)
}

pub(super) fn check_page_plan(op: &Operation, page: &Page) -> Result<()> {
    if !op.service_calls.is_empty() || page.span != op.execute || op.span.file != op.execute.file {
        return Err(error(&op.execute, "分页须由根操作直接执行"));
    }
    check_page(page, &op.execute)
}

pub fn check_plan<'a>(
    op: &Operation,
    query: &Query,
    model: impl Fn(&str) -> Option<&'a Model>,
) -> Result<()> {
    let base = model(&query.model).ok_or_else(|| error(&op.span, "找不到本模块的分页模型"))?;
    check_page_plan(op, &query.page)?;
    check_projection(&query.projection, "list", &op.execute, |source| {
        let target = model(&source.model)
            .ok_or_else(|| error(&source.span, "分页投影目标须属于当前模块"))?;
        resolve_field(base, target, source)
    })?;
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
    predicate::check_exists(base, query.filters.len(), &query.exists, |key| {
        model(&key.model).ok_or_else(|| error(&key.span, "找不到同一模块内的子模型"))
    })?;
    check_page_order(base, query, &op.span, model)
}

pub fn compile(catalog: &Catalog, op: &input::Operation, query: &input::Query) -> Result<Query> {
    let model = catalog.model(&query.model, &op.execute)?;
    let mut protected_inputs = Vec::new();
    let (filters, options) = match (&op.request, &query.inline_page) {
        (Some(name), None) => {
            let request = catalog.contract(name, "Request.page", &op.span)?;
            let options = request
                .page
                .as_ref()
                .ok_or_else(|| error(&request.span, "缺少分页声明"))?;
            (
                filters(catalog, model, request, query, &mut protected_inputs)?,
                options,
            )
        }
        (None, Some(options)) if query.filters.is_empty() => (Vec::new(), options),
        _ => {
            return Err(error(
                &op.span,
                "分页无筛选时请直接使用 Request.page({})，有筛选时请使用具名请求类",
            ));
        }
    };
    let page = compile_page(options, &op.execute)?;
    if query.selected != query.response {
        return Err(error(
            &op.execute,
            "db.select 与 Response.page 必须引用同一份行声明",
        ));
    }
    let response = catalog.contract(&query.response, "Response", &op.span)?;
    let projection = projection(catalog, model, response, "list")?;

    predicate::check_exists(model, filters.len(), &query.exists, |key| {
        catalog.model(&key.model, &key.span)
    })?;
    let result = Query {
        model: model.name.clone(),
        projection,
        filters,
        protected_inputs,
        exists: query.exists.clone(),
        order_by: order_terms(model, &query.order_by)?,
        page,
    };
    check_page_order(model, &result, &op.span, |name| {
        catalog.models.get(name).copied()
    })?;
    Ok(result)
}
