//! 父页、合计和每组预览必须使用同一关联角色及同一可见子集。
use crate::{
    Catalog, Result, error,
    input::{self, Computed},
    predicate::{self, direct},
    query,
};
use nowui_ir::{
    Aggregate, Field, FieldKind, FieldRef, GroupedQuery, Model, OrderBy, Page, Preview, Projection,
    SourceSpan,
};

// 当前游标合同不接受自定义页长。重读和生成计划共用相同的默认值与上限。
const DEFAULT_PAGE_SIZE: u32 = 20;
const MAX_PAGE_SIZE: u32 = 100;

fn check_preview(limit: u32, site: &SourceSpan) -> Result<()> {
    if !(1..=100).contains(&limit) {
        return Err(error(site, "每组预览上限须在 1 至 100 内"));
    }
    Ok(())
}

pub fn column(model: &Model, source: &input::Column) -> Result<FieldRef> {
    let reference = FieldRef {
        model: source.model.clone(),
        field: source.field.clone(),
        via: source.via.clone(),
        span: source.span.clone(),
    };
    direct(model, &reference)?;
    Ok(reference)
}

pub fn grouped_sum(model: &Model, sum: &input::Sum) -> Result<FieldRef> {
    if sum.nullable {
        return Err(error(
            &sum.span,
            "分组合计沿用原列的可空性，请省略第二个参数",
        ));
    }
    column(model, &sum.column)
}

pub fn sum_source<'a>(model: &'a Model, source: &FieldRef) -> Result<&'a Field> {
    let field = direct(model, source)?;
    if field.kind != FieldKind::Integer {
        return Err(error(&source.span, "合计仅支持当前模型的普通整数列"));
    }
    Ok(field)
}

fn binding(model: &Model, parameter: &input::Parameter) -> Result<FieldRef> {
    let source = parameter
        .source
        .as_ref()
        .ok_or_else(|| error(&parameter.span, "必须引用实际的模型字段"))?;
    column(model, source)
}

fn order(model: &Model, terms: &[OrderBy], site: &SourceSpan) -> Result<()> {
    let mut stable = false;
    for term in terms {
        let field = direct(model, &term.field)?;
        query::check_order_type(field, &term.field.span)?;
        if field.nullable {
            return Err(error(&term.field.span, "分组查询仅支持按非空字段排序"));
        }
        stable = field.kind == FieldKind::PrimaryKey;
    }
    if !stable {
        return Err(error(
            terms.last().map_or(site, |t| &t.span),
            "最后一个排序字段须为当前模型的主键",
        ));
    }
    Ok(())
}

pub fn check_bounds(q: &GroupedQuery) -> Result<()> {
    if q.page.default_page_size != DEFAULT_PAGE_SIZE || q.page.max_page_size != MAX_PAGE_SIZE {
        return Err(error(
            &q.page.span,
            "游标页长须与分组声明的默认值及上限一致",
        ));
    }
    check_preview(q.preview.limit, &q.preview.span)
}

// 编译和候选交付共用同一份来源核对。入选、统计、预览必须沿同一外键。
pub fn check_sources(parent: &Model, child: &Model, q: &GroupedQuery) -> Result<()> {
    query::check_projection(&q.projection, "list", &q.page.span, |source| {
        direct(parent, source)
    })?;
    query::check_projection(
        &q.preview.projection,
        &q.preview.items_name,
        &q.preview.span,
        |source| direct(child, source),
    )?;
    let key = direct(parent, &q.key)?;
    if key.kind != FieldKind::PrimaryKey
        || q.order_by.len() != 1
        || !q.projection.iter().any(|p| p.field.field == key.name)
    {
        return Err(error(
            &q.sites.collect_keys,
            "父页必须直接投影原主键并只按该键排序",
        ));
    }
    order(parent, &q.order_by, &q.page.span)?;
    let foreign = predicate::relation(
        parent,
        child,
        &q.foreign_key,
        &q.conditions,
        &q.sites.exists,
    )?;
    for key in [&q.aggregate.key, &q.preview.key] {
        if direct(child, key)?.id != foreign.id {
            return Err(error(&key.span, "统计和预览必须按入选时的同一外键分组"));
        }
    }
    if sum_source(child, &q.aggregate.sum)?.nullable {
        return Err(error(
            &q.aggregate.sum.span,
            "分组预览的合计仅支持非空普通整数列",
        ));
    }
    order(child, &q.preview.order_by, &q.preview.span)
}

pub fn response<'a>(
    catalog: &'a Catalog,
    name: &str,
    span: &SourceSpan,
) -> Result<&'a input::Contract> {
    let row = catalog.contract(name, "Response", span)?;
    if !(1..=32).contains(&row.fields.len()) {
        return Err(error(&row.span, "投影需要 1 至 32 个字段"));
    }
    for output in &row.fields {
        if output.optional || output.name.len() > 63 {
            return Err(error(
                &output.span,
                "返回字段必须明确提供，名称不能超过 63 字节",
            ));
        }
    }
    Ok(row)
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::GroupedQuery,
) -> Result<GroupedQuery> {
    crate::check_declared_error(&q.missing_error).map_err(|reason| {
        error(&q.missing_error_span, reason)
            .suggest("请在 errors 和 api.fail 中使用同一个未被框架保留的错误码。")
    })?;
    let parent = catalog.model(&q.model, &op.execute)?;
    let child = catalog.model(&q.foreign_key.model, &q.foreign_key.span)?;
    let header = response(catalog, &q.header, &op.execute)?;
    let key = binding(parent, header.parameter(&q.key, &q.sites.collect_keys)?)?;

    let totals = response(catalog, &q.aggregate, &q.aggregate_span)?;
    let index = binding(child, totals.parameter(&q.index_key, &q.sites.index)?)?;
    if index.field != q.foreign_key.field || totals.fields.len() != 3 {
        return Err(error(
            &q.sites.index,
            "汇总行须按原外键建立索引，且只包含键、计数与合计",
        ));
    }
    let preview = response(catalog, &q.preview, &q.preview_span)?;
    let mut preview_projection = Vec::new();
    for item in &preview.fields {
        preview_projection.push(Projection {
            masked: None,
            name: item.name.clone(),
            field: binding(child, item)?,
            span: item.span.clone(),
        });
    }

    // 按绑定核对每个公开字段的真正来源，不按名称猜测计数、合计和预览的对应关系。
    let output = response(catalog, &q.output, &op.span)?;
    check_preview(q.limit, &q.preview_span)?;
    if output.fields.len() != q.mapping.len() {
        return Err(error(&q.sites.result, "返回值必须覆盖全部公开字段"));
    }
    let mut projection = Vec::new();
    let mut count_name = None;
    let mut sum = None;
    let mut items_name = None;
    let mut has_more_name = None;
    for mapping in &q.mapping {
        let target = output.parameter(&mapping.name, &mapping.span)?;
        match (mapping.role.as_str(), &target.computed) {
            ("header", None) => {
                let source = binding(parent, header.parameter(&mapping.field, &mapping.span)?)?;
                if binding(parent, target)?.field != source.field {
                    return Err(error(&mapping.span, "父行输出来源与字段声明不一致"));
                }
                projection.push(Projection {
                    masked: None,
                    name: target.name.clone(),
                    field: source,
                    span: mapping.span.clone(),
                });
            }
            ("aggregate", Some(Computed::Int64)) => {
                let source = totals.parameter(&mapping.field, &mapping.span)?;
                match &source.computed {
                    Some(Computed::Count) if count_name.is_none() => {
                        count_name = Some(target.name.clone())
                    }
                    Some(Computed::Sum(definition)) if sum.is_none() => {
                        sum = Some((target.name.clone(), grouped_sum(child, definition)?));
                    }
                    _ => return Err(error(&mapping.span, "计数与合计各需一处 Int64 输出")),
                }
            }
            ("preview", None) if mapping.field == "list" && items_name.is_none() => {
                let array = target
                    .array
                    .as_ref()
                    .ok_or_else(|| error(&target.span, "预览结果须为数组"))?;
                if array.row != q.preview
                    || array.min_items != 0
                    || array.max_items != Some(q.limit)
                {
                    return Err(error(
                        &q.preview_span,
                        "takePer 的行类型和数量必须与预览数组声明一致",
                    ));
                }
                items_name = Some(target.name.clone());
            }
            ("preview", Some(Computed::Boolean))
                if mapping.field == "hasMore" && has_more_name.is_none() =>
            {
                has_more_name = Some(target.name.clone());
            }
            _ => return Err(error(&mapping.span, "结果声明和实际赋值用途不一致")),
        }
    }
    let (Some(count_name), Some((sum_name, sum)), Some(items_name), Some(has_more_name)) =
        (count_name, sum, items_name, has_more_name)
    else {
        return Err(error(&q.sites.result, "缺少计数、合计、预览或组内后续标志"));
    };
    if projection.is_empty() || projection.len() != header.fields.len() {
        return Err(error(&header.span, "父行投影只允许选择实际返回的字段"));
    }
    let query = GroupedQuery {
        model: parent.name.clone(),
        key,
        projection,
        order_by: q.order_by.clone(),
        page: Page {
            default_page_size: DEFAULT_PAGE_SIZE,
            max_page_size: MAX_PAGE_SIZE,
            span: op.execute.clone(),
        },
        child_model: child.name.clone(),
        foreign_key: q.foreign_key.clone(),
        conditions: q.conditions.clone(),
        aggregate: Aggregate {
            key: q.aggregate_key.clone(),
            count_name,
            sum_name,
            sum,
            span: q.aggregate_span.clone(),
        },
        preview: Preview {
            key: q.preview_key.clone(),
            projection: preview_projection,
            order_by: q.preview_order.clone(),
            limit: q.limit,
            items_name,
            has_more_name,
            span: q.preview_span.clone(),
        },
        missing_error: q.missing_error.clone(),
        sites: q.sites.clone(),
    };
    check_sources(parent, child, &query)?;
    Ok(query)
}
