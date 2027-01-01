//! 保护要求是静态声明。通过形状核对不代表已取得存储、读取或展示权限。
use super::{
    Action, ApiPlan, FieldKind, KeyPredicate, Projection, ReadBound, SourceSpan, bounded::contains,
};
use serde::{Deserialize, Deserializer, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sensitive {
    /// sensitive: true 整项。
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Masked {
    pub mask: Mask,
    /// 完整的 Field.masked 调用及规则字面量。
    pub span: SourceSpan,
    pub rule_span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mask {
    Phone,
}

// 只允许省略，显式 null 不能降级为普通字段。
pub(super) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn masked(p: &Projection) -> bool {
    p.masked.is_some()
}

// 即使模型标记被移除，也须发现残留在其他操作中的脱敏用途。
fn has_mask(action: &Action) -> bool {
    match action {
        Action::Query(q) => q.projection.iter().any(masked),
        Action::BoundedQuery(q) => q.projection.iter().any(masked),
        Action::GroupedQuery(q) => q.projection.iter().chain(&q.preview.projection).any(masked),
        Action::CollectionQuery(q) => [&q.key, &q.version, &q.member].into_iter().any(masked),
        Action::CollectionSave(q) => [
            &q.key,
            &q.version,
            &q.member,
            &q.target,
            &q.current_key,
            &q.current_version,
        ]
        .into_iter()
        .any(masked),
        Action::Create(c) => c.result.projection.iter().any(masked),
        Action::Command(c) => c.result.iter().any(|r| r.projection.iter().any(masked)),
        Action::VariantCommand(c) => c.branches.iter().any(|b| {
            b.command
                .result
                .iter()
                .any(|r| r.projection.iter().any(masked))
        }),
        Action::AggregateQuery(_) | Action::TotalQuery(_) | Action::Delete(_) => false,
    }
}

impl ApiPlan {
    /// 受保护装配目前只用于静态核对，不能进入普通执行、候选或迁移。
    pub fn requires_protection(&self) -> bool {
        self.models
            .iter()
            .any(|m| m.fields.iter().any(|f| f.sensitive.is_some()))
            || self.operations.iter().any(|op| has_mask(&op.action))
    }

    pub fn check_protection(&self) -> Result<(), (&SourceSpan, &'static str)> {
        if !self.requires_protection() {
            return Ok(());
        }
        for model in &self.models {
            for field in &model.fields {
                let Some(mark) = &field.sensitive else {
                    continue;
                };
                if field.kind != FieldKind::Text
                    || field.default.is_some()
                    || !contains(&field.span, &mark.span)
                    || field.span.start >= mark.span.start
                    || mark.span.end >= field.span.end
                {
                    return Err((&mark.span, "保护标记须来自无默认值的原文本列"));
                }
                for group in model.unique.iter().chain(&model.indexes) {
                    if group.fields.iter().any(|k| k.field_id == field.id)
                        || matches!(&group.predicate,Some(KeyPredicate::IsNull {field_id,..}) if *field_id==field.id)
                    {
                        return Err((&group.span, "受保护文本暂不支持索引、唯一组或条件声明"));
                    }
                }
            }
        }
        for op in &self.operations {
            let Action::BoundedQuery(q) = &op.action else {
                return Err((&op.execute, "受保护计划仅支持按主键排序的限量根查询"));
            };
            let Some(model) = self
                .models
                .iter()
                .find(|m| m.module_id == op.module_id && m.name == q.model)
            else {
                return Err((&op.span, "须从根模块的实际模型读取"));
            };
            if !op.service_calls.is_empty()
                || !matches!(q.bound, ReadBound::Limit { limit: 1..=100, .. })
                || !matches!(q.order_by.as_slice(),[order] if order.field.via.is_none() && order.field.model == model.name &&
                    model.fields.iter().any(|f| f.name == order.field.field && f.kind == FieldKind::PrimaryKey))
            {
                return Err((&op.execute, "受保护计划须从本表按主键排序并限量读取"));
            }
            for p in &q.projection {
                let source = &p.field;
                let Some(field) = model.fields.iter().find(|f| {
                    f.name == source.field && source.model == model.name && source.via.is_none()
                }) else {
                    return Err((&source.span, "投影必须直接引用本表原列"));
                };
                if field.sensitive.is_some() != p.masked.is_some() {
                    return Err((&p.span, "脱敏投影必须对应受保护原列，当前不支持交付原文"));
                }
                if let Some(mask) = &p.masked
                    && (!contains(&p.span, &mask.span)
                        || p.span.start >= mask.span.start
                        || !contains(&mask.span, &source.span)
                        || mask.span.start >= source.span.start
                        || !contains(&mask.span, &mask.rule_span)
                        || source.span.end >= mask.rule_span.start
                        || mask.rule_span.end >= mask.span.end)
                {
                    return Err((&p.span, "脱敏调用、原列和规则位置不符"));
                }
            }
        }
        Ok(())
    }
}
