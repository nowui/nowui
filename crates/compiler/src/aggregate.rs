//! 在同一集合上完成筛选、分组和限量。排序必须复用投影中的合计和分组键。
use crate::{
    Catalog, Result, bounded, error, grouped,
    input::{self, Computed},
    predicate::{self, direct},
};
use nowui_ir::{
    Aggregate, AggregateOrderBy, AggregateOrderKind, AggregateQuery, Direction, FieldKind, Model,
};

// 排序项只引用同一投影的两个角色，重读时仍须核对原列、角色顺序和实际限量。
pub fn check_sources(model: &Model, q: &AggregateQuery) -> Result<()> {
    predicate::check(model, &q.conditions, &q.where_span)?;
    let key = direct(model, &q.aggregate.key)?;
    if key.kind != FieldKind::Reference || key.nullable {
        return Err(error(&q.aggregate.key.span, "当前分组键必须是非空外键"));
    }
    grouped::check_sum(model, &q.aggregate.sum)?;
    let [first, second] = &q.order_by;
    if first.kind != AggregateOrderKind::Sum || first.direction != Direction::Desc {
        return Err(error(&first.span, "必须按本次投影中的同一合计降序排列"));
    }
    if second.kind != AggregateOrderKind::Key || second.direction != Direction::Asc {
        return Err(error(&second.span, "合计并列时必须按原分组键升序排列"));
    }
    if !(1..=bounded::MAX_ROWS).contains(&q.limit)
        || !(q.limit..=bounded::MAX_ROWS).contains(&q.result_max_items)
    {
        return Err(error(
            &q.limit_span,
            "分组限量须在 1 至 100 之间且不超过结果数组容量",
        ));
    }
    Ok(())
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::AggregateQuery,
) -> Result<AggregateQuery> {
    if op.request.is_some() || !(1..=bounded::MAX_ROWS).contains(&q.limit) {
        return Err(error(
            &q.limit_span,
            "分组限量须省略请求声明，limit 为 1 至 100 的常量",
        ));
    }
    let model = catalog.model(&q.model, &op.execute)?;
    let key = direct(model, &q.key)?;

    let row = grouped::response(catalog, &q.selected, &op.execute)?;
    let mut key_output = None;
    let mut count = None;
    let mut total = None;
    for output in &row.fields {
        match (&output.source, &output.computed) {
            (Some(source), None) if key_output.is_none() => {
                if source.model != model.name || source.field != key.name || source.via.is_some() {
                    return Err(error(&source.span, "分组投影必须直接返回原分组键"));
                }
                key_output = Some(output);
            }
            (None, Some(Computed::Count)) if count.is_none() => count = Some(output),
            (None, Some(Computed::Sum { column })) if total.is_none() => {
                total = Some((output, grouped::column(model, column)?));
            }
            _ => {
                return Err(error(
                    &output.span,
                    "分组投影只允许分组键、计数和合计各一项",
                ));
            }
        }
    }
    let (Some(key_output), Some(count), Some((total, sum))) = (key_output, count, total) else {
        return Err(error(
            &row.span,
            "分组投影须同时声明分组键、Field.count() 和 Field.sum(...)",
        ));
    };

    let first = &q.sum_order;
    if first.projection != q.selected || first.name != total.name {
        return Err(error(&first.span, "必须按本次投影中的同一合计降序排列"));
    }
    let second = &q.key_order;
    if direct(model, &second.field)?.id != key.id {
        return Err(error(&second.span, "合计并列时必须按原分组键升序排列"));
    }

    let result = bounded::result_field(catalog, &q.response, &q.result, &q.result_span)?;
    let capacity = bounded::list_capacity(result, &q.selected, q.limit)?;
    let query = AggregateQuery {
        model: model.name.clone(),
        conditions: q.conditions.clone(),
        where_span: q.where_span.clone(),
        aggregate: Aggregate {
            key: q.key.clone(),
            count_name: count.name.clone(),
            sum_name: total.name.clone(),
            sum,
            span: q.group_span.clone(),
        },
        key_name: key_output.name.clone(),
        key_span: key_output.span.clone(),
        count_span: count.span.clone(),
        order_by: [
            AggregateOrderBy {
                kind: AggregateOrderKind::Sum,
                direction: first.direction,
                span: first.span.clone(),
            },
            AggregateOrderBy {
                kind: AggregateOrderKind::Key,
                direction: second.direction,
                span: second.span.clone(),
            },
        ],
        limit: q.limit,
        limit_span: q.limit_span.clone(),
        result: q.result.clone(),
        result_span: q.result_span.clone(),
        result_max_items: capacity,
    };
    check_sources(model, &query)?;
    Ok(query)
}
