//! 用本模型声明的完整唯一组证明单行。数据库实际保护由执行前准入另验。
use crate::{Result, error, field, input};
use nowui_ir::{
    BoundedQuery, FieldKind, KeyGroup, KeyPredicate, Model, Operation, ReadBound, SourceSpan,
    UniqueMatch,
};
use std::collections::HashSet;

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
        return Err(error(span, "one 须匹配唯一组的全部 1 至 32 个键字段"));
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

pub fn compile(model: &Model, request: &input::Contract, query: &input::One) -> Result<ReadBound> {
    if model.unique.is_empty() {
        return Err(error(
            &query.where_span,
            "当前模型没有声明可用于 one 的唯一组，请按完整主键读取",
        ));
    }
    let mut keys = Vec::new();
    let mut used = HashSet::new();
    for term in &query.keys {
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
        keys.push(UniqueMatch {
            field_id: column.id.clone(),
            input: term.input.clone(),
            span: term.span.clone(),
            field_span: term.field_span.clone(),
            input_span: term.input_span.clone(),
            source_span: source.span.clone(),
        });
    }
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
    let group = match_group(model, &keys, predicate.as_ref(), &query.where_span)?;
    request.check_used(&used)?;
    keys.sort_by_key(|key| {
        group
            .fields
            .iter()
            .position(|member| member.field_id == key.field_id)
    });
    Ok(ReadBound::UniqueOne {
        keys,
        predicate,
        group_span: group.span.clone(),
        where_span: query.where_span.clone(),
    })
}

fn contains(outer: &SourceSpan, inner: &SourceSpan) -> bool {
    outer.file == inner.file
        && outer.start <= inner.start
        && inner.start < inner.end
        && inner.end <= outer.end
}

pub fn check_plan(model: &Model, op: &Operation, query: &BoundedQuery) -> Result<()> {
    let ReadBound::UniqueOne {
        keys,
        predicate,
        group_span,
        where_span,
    } = &query.bound
    else {
        return Ok(());
    };
    super::check_result_name(&query.result, &query.result_span)?;
    if !op.service_calls.is_empty()
        || !query.order_by.is_empty()
        || query.result_max_items.is_some()
        || query.projection.is_empty()
        || query.projection.len() > 32
    {
        return Err(error(
            &op.execute,
            "唯一组读取只支持本模型直接返回单行或 null",
        ));
    }
    let mut names = HashSet::new();
    for projection in &query.projection {
        let source = &projection.field;
        if source.model != model.name
            || source.via.is_some()
            || !crate::valid_name(&projection.name)
            || !names.insert(&projection.name)
        {
            return Err(error(
                &source.span,
                "唯一组读取只支持本模型直接投影且名称不可重复",
            ));
        }
        field(model, &source.field, &source.span)?;
    }
    let group = match_group(model, keys, predicate.as_ref(), where_span)?;
    if group.span != *group_span
        || !group
            .fields
            .iter()
            .map(|k| &k.field_id)
            .eq(keys.iter().map(|k| &k.field_id))
    {
        return Err(error(group_span, "唯一组的声明位置或成员顺序与模型不符"));
    }
    if where_span.file != op.execute.file
        || op.span.file != op.execute.file
        || where_span.end > op.execute.start
        || (keys.len() == 1 && predicate.is_none() && keys[0].span != *where_span)
    {
        return Err(error(where_span, "唯一键条件须属于本次 one 读取"));
    }
    for key in keys {
        if !contains(where_span, &key.span)
            || !contains(&key.span, &key.field_span)
            || !contains(&key.span, &key.input_span)
            || key.field_span.start != key.span.start
            || key.input_span.end != key.span.end
            || key.field_span.end >= key.input_span.start
            || key.source_span.file.is_empty()
            || key.source_span.start >= key.source_span.end
        {
            return Err(error(&key.span, "唯一键等值与输入来源位置不符"));
        }
    }
    if let Some(KeyPredicate::IsNull {
        span, field_span, ..
    }) = predicate
        && (!contains(where_span, span)
            || !contains(span, field_span)
            || field_span.start != span.start)
    {
        return Err(error(span, "条件唯一的空值比较位置不符"));
    }
    Ok(())
}
