//! 与认证集合一同选用的单跳分页。逐项保留实际模型和列，不合并授权范围。
use super::{Error, PageGroup, check_filter_sites, contains, page::fields};
use crate::{
    ApiPlan, Field, FieldKind, FieldRef, Filter, Model, Operation, Operator, OrderBy, Projection,
    Query, Relation,
};
use std::collections::HashSet;

#[derive(Debug)]
pub struct RelatedPage<'a> {
    pub operation: &'a Operation,
    pub query: &'a Query,
    /// 连接两端。可空外键只用于展示，授权还须核对外键本身的读取用途。
    pub relation: Relation<'a>,
    pub read: Vec<(&'a Projection, &'a Model, &'a Field)>,
    /// 实际采用哪些条件由本次请求决定。
    pub filter: Vec<(&'a Filter, &'a Model, &'a Field)>,
    pub order: Vec<(&'a OrderBy, &'a Model, &'a Field)>,
}

impl ApiPlan {
    /// 仅从已重读的计划解析静态用途。两端行范围须由同一条完整授权路径证明。
    pub fn authentication_related_page(&self) -> Result<RelatedPage<'_>, Error<'_>> {
        match self.checked_page_group()? {
            Some(PageGroup::Related(page)) => Ok(page),
            _ => Err((
                &self.assembly.application.span,
                "需要与认证集合一同选用的独立关联分页",
            )),
        }
    }
}

pub(super) fn resolve<'a>(
    plan: &'a ApiPlan,
    operation: &'a Operation,
    query: &'a Query,
    child: &'a Model,
    link: &'a Projection,
) -> Result<RelatedPage<'a>, Error<'a>> {
    if query.page.span != operation.execute
        || !query.exists.is_empty()
        || query.projection.len() > 32
        || query.filters.len() > 62
        || !(1..=2).contains(&query.order_by.len())
    {
        return Err((
            &operation.execute,
            "关联分页仅支持单跳展示、直接筛选和稳定排序",
        ));
    }
    check_filter_sites(operation, query)?;
    let mut ids = HashSet::new();
    let local = fields(child, &mut ids)?;
    let relation = link
        .field
        .via
        .as_ref()
        .and_then(|name| local.get(name))
        .and_then(|field| plan.display_relation(child, field))
        .ok_or((&link.field.span, "关联展示须经本表外键指向同模块的唯一主键"))?;
    let parent = relation.parent;
    if parent.id == child.id || parent.fields.iter().any(|f| f.sensitive.is_some()) {
        return Err((&link.field.span, "关联目标须为独立的普通模型"));
    }
    let remote = fields(parent, &mut ids)?;
    let column = |source: &'a FieldRef| {
        let (model, columns) = match &source.via {
            None => (child, &local),
            Some(role) if role == &relation.foreign.name => (parent, &remote),
            Some(_) => return Err((&source.span, "关联分页须沿同一外键角色")),
        };
        let field = columns
            .get(&source.field)
            .copied()
            .ok_or((&source.span, "分页用途缺少原列"))?;
        if source.model != model.name
            || (field.kind == FieldKind::Reference && field.nullable)
            || matches!(field.kind, FieldKind::Decimal | FieldKind::Currency)
        {
            return Err((&source.span, "分页原列归属不符或类型未支持"));
        }
        Ok((model, field))
    };
    let mut outputs = HashSet::new();
    let mut read = Vec::new();
    for item in &query.projection {
        let (model, field) = column(&item.field)?;
        if item.name.is_empty()
            || !outputs.insert(&item.name)
            || !contains(&item.span, &item.field.span)
            || item.field.span.end != item.span.end
        {
            return Err((&item.span, "关联分页输出名或原列位置不符"));
        }
        read.push((item, model, field));
    }
    let mut inputs = HashSet::from(["pageIndex", "pageSize", "cursor"]);
    let mut filter = Vec::new();
    for item in &query.filters {
        let (model, field) = column(&item.field)?;
        let valid = if item.field.via.is_some() {
            !relation.foreign.nullable
                && !field.nullable
                && !item.required
                && (item.operator == Operator::Equal || field.kind == FieldKind::Text)
        } else {
            item.operator == Operator::Equal
        };
        if !valid
            || item.input.is_empty()
            || !inputs.insert(&item.input)
            || item
                .input_constraint
                .as_ref()
                .is_some_and(|rule| rule.field_id != field.id)
        {
            return Err((
                &item.span,
                "关联筛选须由本次输入绑定原列，目标仅支持非空可选等值或文本包含",
            ));
        }
        filter.push((item, model, field));
    }
    let mut order = Vec::new();
    for (index, item) in query.order_by.iter().enumerate() {
        let (model, field) = column(&item.field)?;
        let valid = if index + 1 == query.order_by.len() {
            item.field.via.is_none() && field.kind == FieldKind::PrimaryKey && !field.nullable
        } else {
            item.field.via.is_some()
                && !relation.foreign.nullable
                && !field.nullable
                && field.kind != FieldKind::Boolean
        };
        if !valid {
            return Err((
                &item.field.span,
                "关联分页可先按非空目标列排序，末项必须是本表主键",
            ));
        }
        order.push((item, model, field));
    }
    Ok(RelatedPage {
        operation,
        query,
        relation,
        read,
        filter,
        order,
    })
}
