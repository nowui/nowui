//! 只读解析实际选用的分页根。静态用途不代表已授权，也不决定可见行。
use super::Error;
use crate::{
    Action, ApiPlan, Field, FieldKind, FieldRef, Filter, Model, Operation, OrderBy, Projection,
    Query,
};
use std::collections::{HashMap, HashSet};

#[derive(Debug)]
pub struct DirectPage<'a> {
    pub operation: &'a Operation,
    pub model: &'a Model,
    pub query: &'a Query,
    pub read: Vec<(&'a Projection, &'a Field)>,
    /// 与查询条件逐项同序。required 为假时由请求是否提供该输入决定是否核权。
    pub filter: Vec<(&'a Filter, &'a Field)>,
    pub order: Vec<(&'a OrderBy, &'a Field)>,
}

impl ApiPlan {
    /// 从已重读的计划取出与认证集合一同选用的唯一普通直接分页根。
    /// 沿用保护校验对选用、来源、严格等值、直接投影及主键排序的检查。
    pub fn authentication_page(&self) -> Result<DirectPage<'_>, Error<'_>> {
        let Some(super::PageGroup::Direct(group)) = self.checked_page_group()? else {
            return Err((
                &self.assembly.application.span,
                "需要与认证集合一同选用的独立普通直接分页集合",
            ));
        };
        let [member] = group.members.as_slice() else {
            return Err((&group.span, "只支持一个普通分页根"));
        };
        let operation = self
            .operations
            .iter()
            .find(|op| op.id == member.id)
            .ok_or((&member.span, "缺少选用的分页根"))?;
        let Action::Query(query) = &operation.action else {
            return Err((&operation.span, "需要普通分页根"));
        };
        let mut models = self
            .models
            .iter()
            .filter(|m| m.module_id == operation.module_id && m.name == query.model);
        let model = models
            .next()
            .ok_or((&operation.span, "分页模型不在根模块内"))?;
        if models.next().is_some()
            || query.page.span != operation.execute
            || query.projection.len() > 32
            || query.filters.len() > 62
        {
            return Err((&operation.execute, "分页模型、终点或字段数量不符"));
        }

        let fields = fields(model, &mut HashSet::new())?;
        let resolve = |source: &FieldRef| fields.get(&source.field).copied();
        let mut outputs = HashSet::new();
        let mut read = Vec::new();
        for item in &query.projection {
            if item.name.is_empty() || !outputs.insert(&item.name) {
                return Err((&item.span, "分页输出名为空或重复"));
            }
            let field = resolve(&item.field).ok_or((&item.field.span, "缺少分页投影原列"))?;
            read.push((item, field));
        }
        let mut inputs = HashSet::from(["pageIndex", "pageSize", "cursor"]);
        let mut filter = Vec::new();
        for item in &query.filters {
            let field = resolve(&item.field).ok_or((&item.field.span, "缺少分页筛选原列"))?;
            if item.input.is_empty()
                || !inputs.insert(&item.input)
                || item
                    .input_constraint
                    .as_ref()
                    .is_some_and(|rule| rule.field_id != field.id)
                || matches!(field.kind, FieldKind::Decimal | FieldKind::Currency)
            {
                return Err((&item.input_span, "分页筛选须分别绑定各自输入和原列"));
            }
            filter.push((item, field));
        }
        let mut order = Vec::new();
        for item in &query.order_by {
            let field = resolve(&item.field).ok_or((&item.field.span, "缺少分页排序原列"))?;
            order.push((item, field));
        }
        Ok(DirectPage {
            operation,
            model,
            query,
            read,
            filter,
            order,
        })
    }
}

pub(super) fn fields<'a>(
    model: &'a Model,
    ids: &mut HashSet<&'a String>,
) -> Result<HashMap<&'a String, &'a Field>, Error<'a>> {
    let mut fields = HashMap::new();
    for field in &model.fields {
        if field.id.is_empty()
            || !ids.insert(&field.id)
            || fields.insert(&field.name, field).is_some()
        {
            return Err((&field.span, "分页原列身份或名称不明确"));
        }
    }
    Ok(fields)
}
