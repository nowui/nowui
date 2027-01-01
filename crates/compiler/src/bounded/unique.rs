//! 完整唯一组保证每个输入至多命中一行。数据库实际保护由执行前准入另验。
use super::MAX_ROWS;
use crate::{Catalog, Result, error, field, input};
use nowui_ir::{
    BoundedQuery, Direction, Field, FieldKind, KeyGroup, KeyPredicate, Model, Operation, OrderBy,
    ReadBound, SourceSpan, UniqueMatch,
};
use std::collections::HashSet;

impl input::UniqueInput {
    pub fn bind(&self, column: &Field, source: &SourceSpan) -> UniqueMatch {
        UniqueMatch {
            field_id: column.id.clone(),
            input: self.input.clone(),
            span: self.span.clone(),
            field_span: self.field_span.clone(),
            input_span: self.input_span.clone(),
            source_span: source.clone(),
        }
    }
}

fn null_field(predicate: Option<&KeyPredicate>) -> Option<&str> {
    predicate.map(|KeyPredicate::IsNull { field_id, .. }| field_id.as_str())
}

/// 查询可交换等值条件的顺序。若命中多组声明，不能凭数组下标选择其中一组。
fn match_group<'a>(
    model: &'a Model,
    keys: &[UniqueMatch],
    predicate: Option<&KeyPredicate>,
    span: &SourceSpan,
) -> Result<&'a KeyGroup> {
    if !(1..=32).contains(&keys.len()) {
        return Err(error(span, "须匹配唯一组的全部 1 至 32 个键字段"));
    }
    if let Some(KeyPredicate::IsNull {
        field_id,
        span,
        field_span,
    }) = predicate
    {
        let column = model
            .fields
            .iter()
            .find(|field| field.id == *field_id)
            .ok_or_else(|| error(field_span, "条件唯一的空值判断须引用本模型字段"))?;
        if matches!(column.kind, FieldKind::Decimal | FieldKind::Currency) {
            return Err(error(
                span,
                "当前不支持在唯一组读取中判断小数或币种是否为 null",
            ));
        }
        if !column.nullable {
            return Err(error(field_span, "条件唯一须判断本模型可空字段是否为 null"));
        }
    }
    let mut ids = HashSet::new();
    for key in keys {
        let column = field(model, &key.input, &key.input_span)?;
        if column.id != key.field_id
            || column.kind != FieldKind::Reference
            || column.nullable
            || !crate::valid_name(&key.input)
        {
            return Err(error(
                &key.field_span,
                "唯一键必须来自本模型同名的非空直接外键",
            ));
        }
        if !ids.insert(&key.field_id) {
            return Err(error(&key.span, "同一唯一键字段不能重复比较"));
        }
    }
    let mut matching = model.unique.iter().filter(|group| {
        group.fields.len() == keys.len()
            && group
                .fields
                .iter()
                .all(|member| ids.contains(&member.field_id))
            && null_field(group.predicate.as_ref()) == null_field(predicate)
    });
    let group = matching.next().ok_or_else(|| {
        error(span, "没有匹配全部等值和适用条件的唯一组")
            .suggest("请核对本模型 unique 的所有成员和适用条件。普通索引不能证明唯一性。")
    })?;
    if matching.next().is_some() {
        return Err(error(span, "条件同时匹配多个唯一组，无法确定所用声明"));
    }
    Ok(group)
}

fn bind_keys(
    model: &Model,
    request: &input::Contract,
    terms: &[input::UniqueInput],
    predicate: Option<&KeyPredicate>,
    where_span: &SourceSpan,
) -> Result<(Vec<UniqueMatch>, SourceSpan)> {
    if model.unique.is_empty() {
        return Err(error(
            where_span,
            "当前模型没有声明唯一组，请按完整主键读取",
        ));
    }
    let mut keys = Vec::new();
    let mut used = HashSet::new();
    for term in terms {
        if term.field != term.input {
            return Err(error(&term.input_span, "唯一键须直接比较同名请求字段"));
        }
        let column = field(model, &term.field, &term.field_span)?;
        let parameter = request.parameter(&term.input, &term.input_span)?;
        let source = parameter
            .source
            .as_ref()
            .ok_or_else(|| error(&parameter.span, "唯一键输入须直接复用模型字段"))?;
        if parameter.optional || parameter.constraint.is_some() {
            return Err(error(&parameter.span, "唯一键输入须必填且直接使用原字段"));
        }
        parameter.check_source(column, &model.name, false, &source.span)?;
        used.insert(&term.input);
        keys.push(term.bind(column, &source.span));
    }
    let group = match_group(model, &keys, predicate, where_span)?;
    request.check_used(&used)?;
    keys.sort_by_key(|key| {
        group
            .fields
            .iter()
            .position(|member| member.field_id == key.field_id)
    });
    Ok((keys, group.span.clone()))
}

pub fn compile(model: &Model, request: &input::Contract, query: &input::One) -> Result<ReadBound> {
    let predicate = if let Some(test) = &query.predicate {
        let column = field(model, &test.field, &test.field_span)?;
        Some(KeyPredicate::IsNull {
            field_id: column.id.clone(),
            span: test.span.clone(),
            field_span: test.field_span.clone(),
        })
    } else {
        None
    };
    let (keys, group_span) = bind_keys(
        model,
        request,
        &query.keys,
        predicate.as_ref(),
        &query.where_span,
    )?;
    Ok(ReadBound::UniqueOne {
        keys,
        predicate,
        group_span,
        where_span: query.where_span.clone(),
    })
}

fn check_array(items: &str, min: u32, max: u32, span: &SourceSpan) -> Result<()> {
    if !crate::valid_name(items) || !(1..=MAX_ROWS).contains(&max) || min > max {
        return Err(error(
            span,
            "复合键数组须有合法名称和 1 至 100 的上限，下限可为零且不能超过上限",
        ));
    }
    Ok(())
}

fn check_width(count: usize, condition: &SourceSpan) -> Result<()> {
    if !(2..=32).contains(&count) {
        return Err(error(
            condition,
            "复合键集合须在同一项中比较完整的 2 至 32 个键字段",
        ));
    }
    Ok(())
}

pub fn compile_set(
    catalog: &Catalog,
    model: &Model,
    request: &input::Contract,
    set: &input::UniqueSet,
) -> Result<ReadBound> {
    let parameter = request.parameter(&set.items, &set.items_span)?;
    let array = parameter
        .array
        .as_ref()
        .filter(|_| !parameter.optional && request.fields.len() == 1)
        .ok_or_else(|| error(&parameter.span, "复合键集合只接受一个必填的具名请求行数组"))?;
    let max_items = array.max_items.unwrap_or(MAX_ROWS);
    check_array(&set.items, array.min_items, max_items, &parameter.span)?;
    check_width(set.keys.len(), &set.where_span)?;
    let row = catalog.contract(&array.row, "Request", &parameter.span)?;
    let (keys, group_span) = bind_keys(model, row, &set.keys, None, &set.where_span)?;
    Ok(ReadBound::UniqueSet {
        items: set.items.clone(),
        items_span: set.items_span.clone(),
        min_items: array.min_items,
        max_items,
        keys,
        group_span,
        where_span: set.where_span.clone(),
    })
}

pub fn check_set_order(model: &Model, order: &[OrderBy], site: &SourceSpan) -> Result<()> {
    let [term] = order else {
        return Err(error(
            order.first().map_or(site, |t| &t.span),
            "复合键集合只支持一项本表主键升序",
        ));
    };
    let key = &term.field;
    if key.model != model.name
        || key.via.is_some()
        || term.direction != Direction::Asc
        || field(model, &key.field, &key.span)?.kind != FieldKind::PrimaryKey
    {
        return Err(error(&term.span, "复合键集合须按本表主键升序读取"));
    }
    Ok(())
}

pub fn check_plan(model: &Model, op: &Operation, query: &BoundedQuery) -> Result<()> {
    let (keys, predicate, group_span, where_span) = match &query.bound {
        ReadBound::UniqueOne {
            keys,
            predicate,
            group_span,
            where_span,
        } => {
            if !query.order_by.is_empty() || query.result_max_items.is_some() {
                return Err(error(&op.execute, "按唯一组读取单行时不接受排序或列表容量"));
            }
            (keys, predicate.as_ref(), group_span, where_span)
        }
        ReadBound::UniqueSet {
            items,
            items_span,
            min_items,
            max_items,
            keys,
            group_span,
            where_span,
        } => {
            check_array(items, *min_items, *max_items, items_span)?;
            check_width(keys.len(), where_span)?;
            if !query
                .result_max_items
                .is_some_and(|n| (*max_items..=MAX_ROWS).contains(&n))
            {
                return Err(error(
                    &query.result_span,
                    "复合键结果容量须覆盖全部请求项且不能超过 100",
                ));
            }
            (keys, None, group_span, where_span)
        }
        _ => return Ok(()),
    };
    let group = match_group(model, keys, predicate, where_span)?;
    if group.span != *group_span
        || !group
            .fields
            .iter()
            .map(|k| &k.field_id)
            .eq(keys.iter().map(|k| &k.field_id))
    {
        return Err(error(group_span, "唯一组的声明位置或成员顺序与模型不符"));
    }
    Ok(())
}
