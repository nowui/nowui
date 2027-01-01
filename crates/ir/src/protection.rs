//! 保护要求是静态声明。通过形状核对不代表已取得存储、读取或展示权限。
use super::service_lock::source as module_source;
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtectedInput {
    pub field_id: String,
    pub input: String,
    /// 请求行属性和其中引用的模型原列名。
    pub span: SourceSpan,
    pub source_span: SourceSpan,
}

pub(super) fn inputs<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<ProtectedInput>, D::Error> {
    let inputs = Vec::<ProtectedInput>::deserialize(d)?;
    if inputs.is_empty() {
        return Err(serde::de::Error::custom(
            "没有受保护输入时须省略 protectedInputs",
        ));
    }
    Ok(inputs)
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
fn has_protected_use(action: &Action) -> bool {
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
        Action::Command(c) => {
            !c.protected_inputs.is_empty()
                || c.result.iter().any(|r| r.projection.iter().any(masked))
        }
        Action::VariantCommand(c) => c.branches.iter().any(|b| {
            !b.command.protected_inputs.is_empty()
                || b.command
                    .result
                    .iter()
                    .any(|r| r.projection.iter().any(masked))
        }),
        Action::AggregateQuery(_) | Action::TotalQuery(_) | Action::Delete(_) => false,
    }
}

type Error<'a> = (&'a SourceSpan, &'static str);

// 同一次编译的模型、响应行和操作声明不能占据同一段源码。
// 多个操作引用同一行声明时，整行来源和用途必须完全相同。
struct Site<'a> {
    first: &'a SourceSpan,
    end: u32,
    row: Option<&'a [Projection]>,
}

fn check_sites<'a>(mut sites: Vec<Site<'a>>) -> Result<(), Error<'a>> {
    sites.sort_unstable_by_key(|s| (&s.first.file, s.first.start));
    for pair in sites.windows(2) {
        let (a, b) = (&pair[0], &pair[1]);
        if a.first.file == b.first.file
            && a.end > b.first.start
            && (a.row.is_none() || a.row != b.row)
        {
            return Err((b.first, "保护声明位置重叠或同一响应行来源不一致"));
        }
    }
    Ok(())
}

fn valid_projection(p: &Projection) -> bool {
    let column = &p.field.span;
    if !contains(&p.span, column)
        || p.span.start >= column.start
        || ((column.end - column.start) as usize) < p.field.field.encode_utf16().count()
    {
        return false;
    }
    let Some(mask) = &p.masked else {
        return column.end == p.span.end;
    };
    let rule = &mask.rule_span;
    contains(&p.span, &mask.span)
        && p.span.start < mask.span.start
        && mask.span.end == p.span.end
        && mask.span.start < column.start
        && column.end < rule.start
        && contains(&mask.span, rule)
        && rule.end < mask.span.end
        && rule.end - rule.start >= r#""phone""#.len() as u32
}

impl ApiPlan {
    /// 受保护装配目前只用于静态核对，不能进入普通执行、候选或迁移。
    pub fn requires_protection(&self) -> bool {
        self.models
            .iter()
            .any(|m| m.fields.iter().any(|f| f.sensitive.is_some()))
            || self
                .operations
                .iter()
                .any(|op| has_protected_use(&op.action))
    }

    pub fn check_protection(&self) -> Result<(), (&SourceSpan, &'static str)> {
        if !self.requires_protection() {
            // 即使两个标记都被删去，调用内部的列也不能充当直接投影末端。
            for op in &self.operations {
                if let Action::BoundedQuery(q) = &op.action
                    && let Some(p) = q.projection.iter().find(|p| !valid_projection(p))
                {
                    return Err((&p.span, "有界查询的直接投影须在原列处结束"));
                }
            }
            return Ok(());
        }
        let mut sites = Vec::new();
        for model in &self.models {
            let module = self
                .assembly
                .modules
                .iter()
                .find(|m| m.id == model.module_id)
                .ok_or((&model.span, "保护声明缺少原模块"))?;
            module_source(module, &model.span)?;
            let mut end = model.span.end;
            for field in &model.fields {
                if field.kind.is_system() {
                    if let Some(mark) = &field.sensitive {
                        return Err((&mark.span, "系统列不能声明受保护文本"));
                    }
                    continue;
                }
                if field.span.file != model.span.file
                    || field.span.start < end
                    || field.span.start >= field.span.end
                {
                    return Err((&field.span, "保护计划中的原列须按同一模型的声明顺序定位"));
                }
                end = field.span.end;
                let Some(mark) = &field.sensitive else {
                    continue;
                };
                if field.kind != FieldKind::Text
                    || field.default.is_some()
                    || !contains(&field.span, &mark.span)
                    || mark.span.end - mark.span.start < "sensitive:true".len() as u32
                    || field.span.start >= mark.span.start
                    || mark.span.end >= field.span.end
                {
                    return Err((&mark.span, "保护标记须来自无默认值的原文本列"));
                }
                for group in model.unique.iter().chain(&model.indexes) {
                    if group.fields.iter().any(|k| k.field_id == field.id)
                        || matches!(&group.predicate, Some(KeyPredicate::IsNull { field_id, .. }) if *field_id == field.id)
                    {
                        return Err((&group.span, "受保护文本暂不支持索引、唯一组或条件声明"));
                    }
                }
            }
            sites.push(Site {
                first: &model.span,
                end,
                row: None,
            });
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
            let primary_order = matches!(q.order_by.as_slice(), [order]
                if order.field.via.is_none() && order.field.model == model.name
                    && model.fields.iter().any(|f| f.name == order.field.field && f.kind == FieldKind::PrimaryKey));
            if !op.service_calls.is_empty()
                || !matches!(q.bound, ReadBound::Limit { limit: 1..=100, .. })
                || !primary_order
            {
                return Err((&op.execute, "受保护计划须从本表按主键排序并限量读取"));
            }
            let module = self
                .assembly
                .modules
                .iter()
                .find(|m| m.id == op.module_id)
                .ok_or((&op.span, "保护查询缺少原模块"))?;
            let first = &q.projection.first().ok_or((&op.span, "缺少投影"))?.span;
            module_source(module, first)?;
            let mut end = first.start;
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
                if p.span.file != first.file || p.span.start < end || !valid_projection(p) {
                    return Err((&p.span, "脱敏调用、原列和规则须按同一响应行的声明顺序定位"));
                }
                end = p.span.end;
            }
            sites.push(Site {
                first,
                end,
                row: Some(&q.projection),
            });
            sites.push(Site {
                first: &op.span,
                end: op.execute.end,
                row: None,
            });
        }
        check_sites(sites)
    }
}
