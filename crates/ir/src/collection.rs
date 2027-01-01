//! 一次读取一个父键下的完整集合。范围授权、同一快照和权威集合版本由执行端核实。
use crate::{
    Action, ApiPlan, Direction, FieldKind, KeyGroup, Model, OnMissing, Operation, OrderBy,
    Projection, Relation, SourceSpan, UniqueMatch,
    bounded::{contains, overlaps},
    valid_declared_error,
    writes::invalid_sequence,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionQuery {
    /// 非空父对象的公开名称与返回值位置。对象声明在 on_missing.response_span。
    pub scope: String,
    pub scope_span: SourceSpan,
    pub key: Projection,
    /// field 引用指定集合范围的子表外键。交付的是独立集合版本，不能用父行版本代替。
    pub version: Projection,
    pub parent: UniqueMatch,
    pub one: SourceSpan,
    pub on_missing: OnMissing,
    /// 成员数组的公开名称、声明、局部绑定与返回值位置。操作终点为 list。
    pub items: String,
    pub items_span: SourceSpan,
    pub items_binding_span: SourceSpan,
    pub result_span: SourceSpan,
    pub member: Projection,
    pub filter: UniqueMatch,
    pub order_by: OrderBy,
    /// 精确覆盖范围外键、成员外键的有序无条件唯一组。
    pub group_span: SourceSpan,
    /// 完整交付上限。超过上限必须失败，不得截断。
    pub max_items: u32,
}

type Error<'a> = (&'a SourceSpan, &'static str);

impl Model {
    /// 范围固定后，成员列在本组内唯一。部分唯一或普通索引不能证明完整顺序。
    pub fn collection_group(&self, foreign_id: &str, member_id: &str) -> Option<&KeyGroup> {
        let mut groups = self.unique.iter().filter(|group| {
            group.predicate.is_none()
                && matches!(group.fields.as_slice(), [left, right]
                    if left.field_id == foreign_id && right.field_id == member_id)
        });
        let group = groups.next()?;
        let left = &group.fields[0].span;
        let right = &group.fields[1].span;
        (groups.next().is_none()
            && group.span.file == self.span.file
            && self.span.end <= group.span.start
            && contains(&group.span, left)
            && contains(&group.span, right)
            && left.end < right.start)
            .then_some(group)
    }
}

impl ApiPlan {
    /// 编译、重读与装载共用。只证明声明与选用关系，完整资格和版本仍须单独核准。
    pub fn collection_relation<'a>(&'a self, op: &'a Operation) -> Result<Relation<'a>, Error<'a>> {
        let Action::CollectionQuery(q) = &op.action else {
            return Err((&op.span, "需要整组读取操作"));
        };
        let relation = self.check_collection_source(op)?;
        q.check_contract()?;
        q.check_sites(op)?;
        Ok(relation)
    }

    pub(crate) fn check_collection_source<'a>(
        &'a self,
        op: &'a Operation,
    ) -> Result<Relation<'a>, Error<'a>> {
        let (key, version, parent_match, filter, projection, order, group_span) = match &op.action {
            Action::CollectionQuery(q) => (
                &q.key,
                &q.version,
                &q.parent,
                &q.filter,
                &q.member,
                &q.order_by,
                &q.group_span,
            ),
            Action::CollectionSave(q) => (
                &q.key,
                &q.version,
                &q.parent,
                &q.filter,
                &q.member,
                &q.order_by,
                &q.group_span,
            ),
            _ => return Err((&op.span, "需要整组操作")),
        };
        if !op.service_calls.is_empty()
            || !self.assembly.groups.iter().any(|group| {
                group.selected_at.is_some()
                    && group.module_id == op.module_id
                    && group
                        .members
                        .iter()
                        .any(|m| m.id == op.id && m.name == op.name && m.declaration == op.span)
            })
        {
            return Err((&op.span, "整组读取须由已选根操作直接执行"));
        }
        if let Some(site) = invalid_sequence([&key.span, &version.span]) {
            return Err((site, "同一父对象须依次声明父主键和集合版本"));
        }
        for term in [parent_match, filter] {
            if !contains(&term.span, &term.field_span)
                || !contains(&term.span, &term.input_span)
                || term.field_span.start != term.span.start
                || term.input_span.end != term.span.end
                || term.field_span.end >= term.input_span.start
            {
                return Err((&term.span, "整组查询的等值条件与字段或输入位置不一致"));
            }
        }
        // 直接投影以原字段名结尾。集合版本字段位于调用内部，末尾至少还有右括号。
        for (output, direct) in [(key, true), (version, false), (projection, true)] {
            if !contains(&output.span, &output.field.span)
                || output.field.span.start == output.span.start
                || (output.field.span.end == output.span.end) != direct
            {
                return Err((&output.field.span, "直接投影与集合版本调用的原列位置不符"));
            }
        }
        let table = |name: &str| {
            self.models
                .iter()
                .find(|m| m.module_id == op.module_id && m.name == name)
        };
        let parent = table(&key.field.model).ok_or((&key.field.span, "找不到整组读取的父模型"))?;
        let child =
            table(&version.field.model).ok_or((&version.field.span, "找不到集合版本来源模型"))?;
        let relation = self
            .relation(
                &op.module_id,
                &child.id,
                &filter.field_id,
                &parent.id,
                &parent_match.field_id,
            )
            .ok_or((
                &filter.field_span,
                "范围外键须直接指向本次读取的父主键，且两列均非空",
            ))?;
        if key.field.via.is_some() || key.field.field != relation.key.name {
            return Err((&key.field.span, "范围对象须直接返回当前父主键"));
        }
        if version.field.via.is_some() || version.field.field != relation.foreign.name {
            return Err((&version.field.span, "集合版本须指向本次成员筛选的同一外键"));
        }
        let source = &projection.field;
        let member = child
            .fields
            .iter()
            .find(|f| f.name == source.field)
            .ok_or((&source.span, "找不到整组读取的成员列"))?;
        if source.via.is_some()
            || source.model != child.name
            || member.id == relation.foreign.id
            || member.kind != FieldKind::Reference
            || member.nullable
            || member.references != relation.foreign.references
        {
            return Err((
                &source.span,
                "成员须直接投影同表指向同一父模型的另一非空外键",
            ));
        }

        if order.direction != Direction::Asc
            || order.field.via.is_some()
            || order.field.model != child.name
            || order.field.field != member.name
        {
            return Err((&order.field.span, "整组读取须按原成员列升序排列"));
        }
        let group = child.collection_group(&relation.foreign.id, &member.id);
        if group.map(|g| &g.span) != Some(group_span) {
            return Err((
                group_span,
                "须按范围外键、成员外键的顺序声明一组无条件唯一键",
            ));
        }
        Ok(relation)
    }
}

impl CollectionQuery {
    fn check_contract(&self) -> Result<(), Error<'_>> {
        for (name, site) in [
            (&self.scope, &self.scope_span),
            (&self.items, &self.items_span),
            (&self.key.name, &self.key.span),
            (&self.version.name, &self.version.span),
            (&self.member.name, &self.member.span),
            (&self.parent.input, &self.parent.source_span),
        ] {
            if name.is_empty() || name.len() > 63 || name.contains('\0') || name == "__proto__" {
                return Err((site, "整组读取的输入和输出须有有效名称"));
            }
        }
        if self.scope == self.items || self.key.name == self.version.name {
            return Err((&self.scope_span, "同一层中的整组响应字段名不能重复"));
        }
        if !(1..=100).contains(&self.max_items) {
            return Err((&self.items_span, "成员数组上限须在 1 至 100 之间"));
        }
        if !valid_declared_error(&self.on_missing.code) {
            return Err((
                &self.on_missing.declaration_span,
                "父行未命中须使用有效的声明错误码",
            ));
        }
        if self.parent.input != self.filter.input
            || self.parent.source_span != self.filter.source_span
        {
            return Err((
                &self.filter.input_span,
                "成员范围与父行必须来自同一必填输入",
            ));
        }
        Ok(())
    }

    fn check_sites<'a>(&'a self, op: &'a Operation) -> Result<(), Error<'a>> {
        let missing = &self.on_missing;
        if let Some(site) = invalid_sequence([
            &op.span,
            &missing.declaration_span,
            &missing.binding_span,
            &self.parent.span,
            &self.one,
            &missing.test_span,
            &missing.fail_span,
            &self.items_binding_span,
            &self.filter.span,
            &self.order_by.span,
            &self.order_by.field.span,
            &op.execute,
            &self.scope_span,
            &self.result_span,
        ]) {
            return Err((
                site,
                "父行读取、判空、成员读取和返回值须按本次根操作源码顺序排列",
            ));
        }
        let declarations = [
            &self.parent.source_span,
            &self.key.span,
            &self.version.span,
            &self.member.span,
            &missing.response_span,
            &self.items_span,
            &self.group_span,
        ];
        check_declarations(op, &declarations)
    }
}

pub(crate) fn check_declarations<'a>(
    op: &Operation,
    declarations: &[&'a SourceSpan],
) -> Result<(), Error<'a>> {
    for (index, site) in declarations.iter().enumerate() {
        if site.file.is_empty()
            || site.start >= site.end
            || site.file == op.span.file && site.end > op.span.start
            || declarations[..index].iter().any(|s| overlaps(site, s))
        {
            return Err((site, "整组操作的各项声明位置不能互相冒用"));
        }
    }
    Ok(())
}
