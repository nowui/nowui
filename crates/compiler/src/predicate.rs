//! 同一个筛选函数的条件必须引用当前模型的同一行。
use crate::{Result, error, field};
use nowui_ir::{
    Comparison, Condition, Exists, Field, FieldKind, FieldRef, MAX_SAFE_INTEGER, Model,
    PredicateValue, SourceSpan,
};

pub fn direct<'a>(model: &'a Model, source: &FieldRef) -> Result<&'a Field> {
    if source.model != model.name || source.via.is_some() {
        return Err(error(&source.span, "需要当前模型的直接字段"));
    }
    field(model, &source.field, &source.span)
}

pub fn relation<'a>(
    parent: &Model,
    child: &'a Model,
    foreign_key: &FieldRef,
    conditions: &[Condition],
    span: &SourceSpan,
) -> Result<&'a Field> {
    let foreign = direct(child, foreign_key)?;
    if foreign.kind != FieldKind::Reference
        || foreign.references.as_ref() != Some(&parent.name)
        || foreign.nullable
    {
        return Err(error(
            &foreign_key.span,
            "关联存在条件需要指向父模型的非空外键",
        ));
    }
    check(child, conditions, span)?;
    Ok(foreign)
}

// 每次调用独立验证一组条件。条件数量共用预算，不改变同一子项的判定范围。
pub fn check_exists<'a>(
    parent: &Model,
    filter_count: usize,
    groups: &[Exists],
    resolve: impl Fn(&FieldRef) -> Result<&'a Model>,
) -> Result<()> {
    let mut count = filter_count;
    for group in groups {
        count += group.conditions.len();
        if count > 64 {
            return Err(error(
                &group.span,
                "分页筛选和关联存在条件合计最多支持 64 项",
            ));
        }
    }
    for group in groups {
        let key = &group.foreign_key;
        let child = resolve(key)?;
        relation(parent, child, key, &group.conditions, &group.span)?;
    }
    Ok(())
}

pub fn check(model: &Model, conditions: &[Condition], span: &SourceSpan) -> Result<()> {
    if !(1..=64).contains(&conditions.len()) {
        return Err(error(span, "筛选函数需要 1 至 64 项可验证的条件"));
    }
    if let Some(site) = nowui_ir::invalid_predicate_span(conditions) {
        return Err(error(
            site,
            "同一筛选函数内的条件顺序、范围或原列位置不一致",
        ));
    }
    for term in conditions {
        let field = direct(model, &term.field)?;
        let supported = match (field.kind, term.comparison, term.value) {
            (FieldKind::Boolean, Comparison::Equal, PredicateValue::Boolean(_)) => true,
            (
                FieldKind::Integer,
                Comparison::Equal | Comparison::GreaterThan,
                PredicateValue::Integer(value),
            ) => (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value),
            _ => false,
        };
        if field.nullable || !supported {
            return Err(error(
                &term.span,
                "条件只支持非空布尔值相等、整数相等和整数大于比较",
            ));
        }
    }
    Ok(())
}
