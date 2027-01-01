//! 保护要求是静态声明。通过形状核对不代表已取得存储、读取或展示权限。
mod authentication;
mod page;
mod pair;
mod related;
pub use authentication::{
    Access, Authentication, AuthenticationField, AuthenticationIntent, AuthenticationSite,
};
pub use page::DirectPage;
pub use pair::{ProtectedColumn, ProtectedPair};
pub use related::RelatedPage;

use super::service_lock::source as module_source;
use super::{
    Action, ApiPlan, Command, FieldKind, KeyPredicate, Model, Operation, Operator, Package,
    Projection, Query, ReadBound, SourceSpan, bounded::contains,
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

// 即使模型标记被移除，也须发现残留在各操作中的脱敏或受保护输入用途。
fn has_protected_use(action: &Action) -> bool {
    match action {
        Action::Authentication(_) => true,
        Action::Query(q) => !q.protected_inputs.is_empty() || q.projection.iter().any(masked),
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
#[derive(PartialEq)]
enum Shared<'a> {
    Authentication(&'a AuthenticationIntent),
    Acceptance(&'a AuthenticationSite),
    Response(&'a [Projection]),
    Request(&'a ProtectedInput, Option<&'a super::InputConstraint>),
}

struct Site<'a> {
    first: &'a SourceSpan,
    end: u32,
    row: Option<Shared<'a>>,
}

fn check_sites<'a>(mut sites: Vec<Site<'a>>) -> Result<(), Error<'a>> {
    sites.sort_unstable_by_key(|s| (&s.first.file, s.first.start));
    for pair in sites.windows(2) {
        let (a, b) = (&pair[0], &pair[1]);
        if a.first.file == b.first.file
            && a.end > b.first.start
            && (a.row.is_none() || a.row != b.row)
        {
            return Err((b.first, "保护声明位置重叠或同一合同来源不一致"));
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

// 一次只核同一条响应行的声明。不同操作可分文件定义，也可复用同一行。
fn response_site<'a>(
    module: &Package,
    projection: &'a [Projection],
    operation: &'a SourceSpan,
) -> Result<Site<'a>, Error<'a>> {
    let first = &projection.first().ok_or((operation, "缺少投影"))?.span;
    module_source(module, first)?;
    let mut end = first.start;
    for p in projection {
        if p.span.file != first.file || p.span.start < end || p.span.start >= p.span.end {
            return Err((&p.span, "同一响应行的属性须按声明顺序定位在同一文件"));
        }
        if p.field.via.is_none() && !valid_projection(p) {
            return Err((&p.span, "直接投影须在原列处结束，脱敏投影须包含原列和规则"));
        }
        end = p.span.end;
    }
    Ok(Site {
        first,
        end,
        row: Some(Shared::Response(projection)),
    })
}

fn check_update<'a>(
    op: &'a Operation,
    command: &'a Command,
    model: &Model,
    module: &Package,
    sites: &mut Vec<Site<'a>>,
) -> Result<(), Error<'a>> {
    if !op.service_calls.is_empty()
        || command.recovery.is_some()
        || command.precondition.is_some()
        || command.result.is_some()
    {
        return Err((
            &op.execute,
            "受保护更新仅支持无回执、无结果且只核对主键和旧版本的直接根命令",
        ));
    }
    if let Some(span) = command.invalid_update_span(&op.span, &op.execute) {
        return Err((span, "受保护更新的原项、赋值、主键和旧版本位置不符"));
    }
    let uses = command.set.iter().map(|a| InputUse {
        field: &a.field,
        name: &a.input,
        required: false,
        rule: a.input_constraint.as_deref(),
        span: &a.span,
    });
    check_inputs(model, module, &command.protected_inputs, uses, sites)
}

// 接收者至少占一个码元，随后是点和实际属性名。标识符允许转义，不能要求等长。
fn fits_access(span: &SourceSpan, name: &str) -> bool {
    span.end.saturating_sub(span.start) as usize >= 2 + name.encode_utf16().count()
}

fn check_filter_sites<'a>(op: &'a Operation, query: &'a Query) -> Result<(), Error<'a>> {
    if let Some(span) = query.invalid_filter_span(&op.span) {
        return Err((span, "受保护筛选的调用、参数和原列位置不符"));
    }
    for filter in &query.filters {
        let method = if filter.required {
            "where"
        } else {
            "wherePresent"
        };
        let source = filter
            .input_alias
            .as_ref()
            .map_or(&filter.input_span, |a| &a.source_span);
        if filter.span.end.saturating_sub(filter.span.start) < method.len() as u32
            || (filter.field.via.is_none() && !fits_access(&filter.field.span, &filter.field.field))
            || !fits_access(source, &filter.input)
        {
            return Err((&filter.span, "实际筛选位置不足以容纳方法、原列或请求属性"));
        }
    }
    Ok(())
}

fn check_filters<'a>(
    op: &'a Operation,
    query: &'a Query,
    model: &Model,
    module: &Package,
    sites: &mut Vec<Site<'a>>,
) -> Result<(), Error<'a>> {
    if !query.exists.is_empty() || query.filters.is_empty() {
        return Err((
            &op.execute,
            "受保护分页须有本表精确筛选，不支持关联存在条件",
        ));
    }
    check_filter_sites(op, query)?;
    for filter in &query.filters {
        if filter.field.model != model.name
            || filter.field.via.is_some()
            || filter.operator != Operator::Equal
        {
            return Err((&filter.field.span, "受保护分页仅支持本表字段的严格等值筛选"));
        }
    }
    let uses = query.filters.iter().map(|f| InputUse {
        field: &f.field.field,
        name: &f.input,
        required: f.required,
        rule: f.input_constraint.as_deref(),
        span: &f.span,
    });
    check_inputs(model, module, &query.protected_inputs, uses, sites)
}

struct InputUse<'a> {
    field: &'a str,
    name: &'a str,
    required: bool,
    rule: Option<&'a super::InputConstraint>,
    span: &'a SourceSpan,
}

fn check_inputs<'a>(
    model: &Model,
    module: &Package,
    protected: &'a [ProtectedInput],
    uses: impl Iterator<Item = InputUse<'a>>,
    sites: &mut Vec<Site<'a>>,
) -> Result<(), Error<'a>> {
    let mut inputs = protected.iter();
    for usage in uses {
        let Some(field) = model.fields.iter().find(|f| f.name == usage.field) else {
            return Err((usage.span, "输入须来自当前模型的原列"));
        };
        if field.sensitive.is_none() {
            continue;
        }
        let input = inputs
            .next()
            .ok_or((usage.span, "受保护用途缺少请求来源"))?;
        if input.input != usage.name || input.field_id != field.id {
            return Err((
                &input.span,
                "受保护输入须按实际使用次序对应实际请求名和原列身份",
            ));
        }
        let span = &input.span;
        let source = &input.source_span;
        module_source(module, span)?;
        if !contains(span, source)
            || span.start >= source.start
            || ((source.end - source.start) as usize) < field.name.encode_utf16().count()
            || protected[0].span.file != span.file
        {
            return Err((source, "受保护原列须来自同一请求行的字段声明"));
        }
        let last = if let Some(rule) = usage.rule {
            if rule.field_id != input.field_id
                || rule.source_span != *source
                || !contains(span, &rule.span)
                || source.end >= rule.span.start
            {
                return Err((&rule.span, "局部限制与受保护输入的原列或声明位置不符"));
            }
            rule.span.end
        } else {
            source.end
        };
        let suffix = span.end - last;
        let close = u32::from(usage.rule.is_some());
        if (usage.required && (suffix < close || (close == 0 && suffix != 0)))
            || (!usage.required && suffix < close + ".optional()".len() as u32)
        {
            return Err((span, "受保护输入的原列、局部限制和可选声明位置不符"));
        }
        sites.push(Site {
            first: span,
            end: span.end,
            row: Some(Shared::Request(input, usage.rule)),
        });
    }
    if let Some(extra) = inputs.next() {
        return Err((&extra.span, "保护输入没有对应的实际用途"));
    }
    Ok(())
}

// 只核对唯一声明的来源与形状，数据库是否已实际保护另验。
fn model_site(model: &Model) -> Result<Site<'_>, Error<'_>> {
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
    }
    for (unique, groups) in [(true, &model.unique), (false, &model.indexes)] {
        for group in groups {
            let protected = |id: &str| {
                model
                    .fields
                    .iter()
                    .find(|f| f.id == id && f.sensitive.is_some())
            };
            if matches!(&group.predicate, Some(KeyPredicate::IsNull { field_id, .. }) if protected(field_id).is_some())
            {
                return Err((&group.span, "受保护字段不能用作唯一条件"));
            }
            let Some((member, field)) = group
                .fields
                .iter()
                .find_map(|k| protected(&k.field_id).map(|f| (k, f)))
            else {
                continue;
            };
            if !unique || group.fields.len() != 1 || group.predicate.is_some() || field.nullable {
                return Err((&group.span, "受保护文本只支持非空单列的无条件唯一声明"));
            }
            if group.span.file != model.span.file
                || end > group.span.start
                || !contains(&group.span, &member.span)
                || !fits_access(&member.span, &field.name)
                || group.span.start >= member.span.start
                || member.span.end >= group.span.end
            {
                return Err((&group.span, "唯一组和原列须定位在本模型的字段声明之后"));
            }
            end = group.span.end;
        }
    }
    Ok(Site {
        first: &model.span,
        end,
        row: None,
    })
}

enum PageGroup<'a> {
    Direct(&'a crate::OperationGroup),
    Related(RelatedPage<'a>),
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
        self.checked_page_group().map(|_| ())
    }

    // 同一次核对保留与认证集合共存的普通分页集合，不能从任一分页操作反推。
    fn checked_page_group(&self) -> Result<Option<PageGroup<'_>>, Error<'_>> {
        if !self.requires_protection() {
            // 即使两个标记都被删去，调用内部的列也不能充当直接投影末端。
            for op in &self.operations {
                match &op.action {
                    Action::Query(q) => {
                        let module = self
                            .assembly
                            .modules
                            .iter()
                            .find(|m| m.id == op.module_id)
                            .ok_or((&op.span, "分页投影缺少原模块"))?;
                        response_site(module, &q.projection, &op.span)?;
                    }
                    Action::BoundedQuery(q) => {
                        if let Some(p) = q
                            .projection
                            .iter()
                            .find(|p| p.field.via.is_none() && !valid_projection(p))
                        {
                            return Err((&p.span, "直接投影须在原列处结束"));
                        }
                    }
                    _ => {}
                }
            }
            return Ok(None);
        }
        let mixed =
            self.operations
                .iter()
                .any(|op| matches!(op.action, Action::Authentication(_)))
                && self.operations.iter().any(
                    |op| matches!(&op.action, Action::Query(q) if q.protected_inputs.is_empty()),
                );
        let pages = if mixed {
            self.authentication_groups()?.1
        } else {
            None
        };
        let mut selected = pages.map(PageGroup::Direct);
        let mut sites = Vec::new();
        for model in &self.models {
            let module = self
                .assembly
                .modules
                .iter()
                .find(|m| m.id == model.module_id)
                .ok_or((&model.span, "保护声明缺少原模块"))?;
            module_source(module, &model.span)?;
            sites.push(model_site(model)?);
        }
        for op in &self.operations {
            let resolve = |name: &str| {
                self.models
                    .iter()
                    .find(|m| m.module_id == op.module_id && m.name == name)
                    .ok_or((&op.span, "须使用根模块的实际模型"))
            };
            let module = self
                .assembly
                .modules
                .iter()
                .find(|m| m.id == op.module_id)
                .ok_or((&op.span, "受保护操作缺少原模块"))?;
            module_source(module, &op.span)?;
            if let Action::Authentication(auth) = &op.action {
                authentication::check(self, op, auth, module, &mut sites)?;
                sites.push(Site {
                    first: &op.span,
                    end: auth.input_span.end,
                    row: None,
                });
                continue;
            }
            sites.push(Site {
                first: &op.span,
                end: op.execute.end,
                row: None,
            });
            let (model, projection, order_by) = match &op.action {
                Action::Command(command) => {
                    check_update(op, command, resolve(&command.model)?, module, &mut sites)?;
                    continue;
                }
                Action::BoundedQuery(q)
                    if matches!(q.bound, ReadBound::Limit { limit: 1..=100, .. }) =>
                {
                    (resolve(&q.model)?, &q.projection, &q.order_by)
                }
                Action::Query(q) => {
                    let model = resolve(&q.model)?;
                    if let Some(group) = pages
                        && let Some(link) = q.projection.iter().find(|p| p.field.via.is_some())
                    {
                        if group.members.len() != 1 {
                            return Err((&group.span, "关联分页集合仅支持一个根操作"));
                        }
                        selected = Some(PageGroup::Related(related::resolve(
                            self, op, q, model, link,
                        )?));
                        sites.push(response_site(module, &q.projection, &op.span)?);
                        continue;
                    }
                    check_filters(op, q, model, module, &mut sites)?;
                    if pages.is_none() && q.protected_inputs.is_empty() {
                        return Err((&op.execute, "受保护分页须声明受保护原列的精确筛选"));
                    }
                    (model, &q.projection, &q.order_by)
                }
                _ => return Err((&op.execute, "受保护计划仅支持限量、精确分页和直接集合更新")),
            };
            let primary_order = matches!(order_by.as_slice(), [order]
                if order.field.via.is_none() && order.field.model == model.name
                    && model.fields.iter().any(|f| f.name == order.field.field && f.kind == FieldKind::PrimaryKey));
            if !op.service_calls.is_empty() || !primary_order {
                return Err((&op.execute, "受保护计划须从本表按主键排序并限量读取"));
            }
            for p in projection {
                let source = &p.field;
                let Some(field) = model.fields.iter().find(|f| {
                    f.name == source.field && source.model == model.name && source.via.is_none()
                }) else {
                    return Err((&source.span, "投影必须直接引用本表原列"));
                };
                if field.sensitive.is_some() != p.masked.is_some() {
                    return Err((&p.span, "脱敏投影必须对应受保护原列，当前不支持交付原文"));
                }
            }
            sites.push(response_site(module, projection, &op.span)?);
        }
        check_sites(sites)?;
        Ok(selected)
    }
}
