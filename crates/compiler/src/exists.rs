//! 一次 whereExists 的所有条件必须指向同一子模型的同一行。
use crate::{Result, error, field};
use nowui_ir::{
    Comparison, Condition, Field, FieldKind, FieldRef, MAX_SAFE_INTEGER, Model, PredicateValue,
    SourceSpan,
};

pub fn direct<'a>(model: &'a Model, source: &FieldRef) -> Result<&'a Field> {
    if source.model != model.name || source.via.is_some() {
        return Err(error(&source.span, "需要当前模型的直接字段"));
    }
    field(model, &source.field, &source.span)
}

pub fn check<'a>(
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
    if !(1..=64).contains(&conditions.len()) {
        return Err(error(span, "关联存在条件需要 1 至 64 项可验证的子项条件"));
    }
    for term in conditions {
        let field = direct(child, &term.field)?;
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
    Ok(foreign)
}
