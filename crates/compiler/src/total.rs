//! 无分组总计由聚合本身保证恰有一行。空输入时仍需交付计数和可空合计。
use crate::{
    Catalog, Result, bounded, error, grouped,
    input::{self, Computed},
    predicate, valid_name,
};
use nowui_ir::{Model, SourceSpan, TotalQuery};

pub fn check_sources(
    model: &Model,
    query: &TotalQuery,
    declaration: &SourceSpan,
    execute: &SourceSpan,
) -> Result<()> {
    predicate::check(model, &query.conditions, &query.where_span)?;
    if grouped::sum_source(model, &query.sum)?.nullable {
        return Err(error(&query.sum.span, "无分组总计仅支持非空普通整数原列"));
    }
    if !valid_name(&query.count_name) {
        return Err(error(&query.count_span, "计数须使用有效字段名"));
    }
    if !valid_name(&query.sum_name) || query.count_name == query.sum_name {
        return Err(error(&query.sum_span, "计数和合计须使用不同的有效字段名"));
    }
    if !valid_name(&query.result) || query.result_min_items != 1 || query.result_max_items != 1 {
        return Err(error(
            &query.result_span,
            "无分组总计必须返回恰有一项的具名数组",
        ));
    }
    if let Some(span) = query.invalid_span(declaration, execute) {
        return Err(error(span, "无分组总计的筛选、投影或返回位置不一致"));
    }
    Ok(())
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::TotalQuery,
) -> Result<TotalQuery> {
    if op.request.is_some() {
        return Err(error(&op.span, "无分组总计暂不支持请求参数"));
    }
    let model = catalog.model(&q.model, &op.execute)?;
    let row = grouped::response(catalog, &q.selected, &op.execute)?;
    let mut count = None;
    let mut total = None;
    for output in &row.fields {
        match &output.computed {
            Some(Computed::Count) if count.is_none() => count = Some(output),
            Some(Computed::Sum(sum)) if total.is_none() => {
                if !sum.nullable {
                    return Err(error(
                        &sum.span,
                        "无分组总计可能没有输入行，须在 Field.sum 中声明 nullable: true",
                    ));
                }
                total = Some((output, grouped::column(model, &sum.column)?));
            }
            _ => return Err(error(&output.span, "无分组总计仅支持各一项计数和合计")),
        }
    }
    let (Some(count), Some((total, sum))) = (count, total) else {
        return Err(error(
            &row.span,
            "无分组总计须同时声明 Field.count() 和 Field.sum(...)",
        ));
    };
    let result = bounded::result_field(catalog, &q.response, &q.result, &q.result_span)?;
    let array = result
        .array
        .as_ref()
        .filter(|array| array.row == q.selected)
        .ok_or_else(|| error(&result.span, "总计数组须使用本次投影"))?;
    let capacity = array.max_items.unwrap_or(bounded::MAX_ROWS);
    if array.min_items != 1 || capacity != 1 {
        return Err(error(
            &result.span,
            "总计数组的 minItems 和 maxItems 均须为 1",
        ));
    }
    let query = TotalQuery {
        model: model.name.clone(),
        conditions: q.conditions.clone(),
        where_span: q.where_span.clone(),
        count_name: count.name.clone(),
        count_span: count.span.clone(),
        sum_name: total.name.clone(),
        sum,
        sum_span: total.span.clone(),
        result: q.result.clone(),
        result_span: q.result_span.clone(),
        result_min_items: array.min_items,
        result_max_items: capacity,
    };
    check_sources(model, &query, &op.span, &op.execute)?;
    Ok(query)
}
