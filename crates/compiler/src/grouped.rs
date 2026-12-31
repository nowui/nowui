//! 父页、合计和每组预览必须使用同一关联角色及同一可见子集。
use crate::{
    Catalog, Result, error, field,
    input::{self, Computed},
};
use nowui_ir::{
    Aggregate, Comparison, Field, FieldKind, FieldRef, GroupedQuery, MAX_SAFE_INTEGER, Model,
    OrderBy, Page, PredicateValue, Preview, Projection, SourceSpan,
};

fn direct<'a>(model: &'a Model, source: &FieldRef) -> Result<&'a Field> {
    if source.model != model.name || source.via.is_some() {
        return Err(error(&source.span, "需要当前模型的直接字段"));
    }
    field(model, &source.field, &source.span)
}

fn column(model: &Model, source: &input::Column) -> Result<FieldRef> {
    let reference = FieldRef {
        model: source.model.clone(),
        field: source.field.clone(),
        via: source.via.clone(),
        span: source.span.clone(),
    };
    direct(model, &reference)?;
    Ok(reference)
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
        if field.nullable || field.kind == FieldKind::Boolean {
            return Err(error(&term.span, "排序键必须是非空的键、数值或文本"));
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

fn check_child(parent: &Model, child: &Model, q: &input::GroupedQuery) -> Result<()> {
    let foreign = direct(child, &q.foreign_key)?;
    if foreign.kind != FieldKind::Reference
        || foreign.references.as_ref() != Some(&parent.name)
        || foreign.nullable
    {
        return Err(error(
            &q.foreign_key.span,
            "关联存在条件需要指向父模型的非空外键",
        ));
    }
    for key in [&q.aggregate_key, &q.preview_key] {
        if direct(child, key)?.id != foreign.id {
            return Err(error(&key.span, "统计和预览必须按入选时的同一外键分组"));
        }
    }
    if q.conditions.is_empty() {
        return Err(error(&q.sites.exists, "缺少可验证的子项条件"));
    }
    for term in &q.conditions {
        let field = direct(child, &term.field)?;
        let supported = match (field.kind, term.comparison, term.value) {
            (FieldKind::Boolean, Comparison::Equal, PredicateValue::Boolean(_)) => true,
            (FieldKind::Integer, _, PredicateValue::Integer(value)) => {
                (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value)
            }
            _ => false,
        };
        if field.nullable || !supported {
            return Err(error(
                &term.span,
                "条件只支持非空布尔值相等、整数相等和整数大小比较",
            ));
        }
    }
    order(child, &q.preview_order, &q.preview_span)
}

fn response<'a>(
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
    let parent = catalog.model(&q.model, &op.execute)?;
    let child = catalog.model(&q.foreign_key.model, &q.foreign_key.span)?;
    check_child(parent, child, q)?;
    let header = response(catalog, &q.header, &op.execute)?;
    let key = binding(parent, header.parameter(&q.key, &q.sites.collect_keys)?)?;
    if direct(parent, &key)?.kind != FieldKind::PrimaryKey || q.order_by.len() != 1 {
        return Err(error(
            &q.sites.collect_keys,
            "游标父页只支持按唯一主键排序和收集键",
        ));
    }
    order(parent, &q.order_by, &op.execute)?;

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
            name: item.name.clone(),
            field: binding(child, item)?,
            span: item.span.clone(),
        });
    }

    // 按绑定核对每个公开字段的真正来源，不按名称猜测计数、合计和预览的对应关系。
    let output = response(catalog, &q.output, &op.span)?;
    if output.fields.len() != q.mapping.len() || q.limit == 0 || q.limit > 100 {
        return Err(error(
            &q.sites.result,
            "返回值必须覆盖全部公开字段，每组预览上限须在 1 至 100 内",
        ));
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
                    Some(Computed::Sum { column: col }) if sum.is_none() => {
                        let reference = column(child, col)?;
                        let field = direct(child, &reference)?;
                        if field.kind != FieldKind::Integer || field.nullable {
                            return Err(error(&col.span, "合计仅支持当前子模型的非空整数列"));
                        }
                        sum = Some((target.name.clone(), reference));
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
    Ok(GroupedQuery {
        model: parent.name.clone(),
        key,
        projection,
        order_by: q.order_by.clone(),
        page: Page {
            default_page_size: 20,
            max_page_size: 100,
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
    })
}
