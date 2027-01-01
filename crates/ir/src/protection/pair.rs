//! 从已核计划借用同一模型的保护用途。实际批准、相等规则和数据库约束须另验。
use super::{Error, ProtectedInput};
use crate::{
    Action, ApiPlan, Assignment, Command, Field, FieldKind, Filter, KeyGroup, Model, Operation,
    Projection, Query, invalid_order_span, uuid_v4,
};

#[derive(Debug)]
pub struct ProtectedPair<'a> {
    pub read: &'a Operation,
    pub query: &'a Query,
    pub write: &'a Operation,
    pub command: &'a Command,
    pub model: &'a Model,
    pub key: &'a Field,
    pub version: &'a Field,
    pub unique: &'a KeyGroup,
    /// 保留筛选顺序。唯一列由 unique 中的字段身份决定。
    pub fields: [ProtectedColumn<'a>; 2],
}

#[derive(Debug)]
pub struct ProtectedColumn<'a> {
    pub field: &'a Field,
    pub filter: &'a Filter,
    pub filter_input: &'a ProtectedInput,
    pub projection: &'a Projection,
    pub assignment: &'a Assignment,
    pub write_input: &'a ProtectedInput,
}

impl ApiPlan {
    /// 只支持同一选用集合内的一个精确分页和一个直接集合更新。
    pub fn protected_pair(&self) -> Result<ProtectedPair<'_>, Error<'_>> {
        let app = &self.assembly.application.span;
        let ([model], [a, b]) = (self.models.as_slice(), self.operations.as_slice()) else {
            return Err((app, "需要同一模型的两个受保护根操作"));
        };
        let (read, write) = if matches!(a.action, Action::Query(_)) {
            (a, b)
        } else {
            (b, a)
        };
        let (Action::Query(query), Action::Command(command)) = (&read.action, &write.action) else {
            return Err((app, "需要受保护精确分页和原项直接更新"));
        };
        self.check_pair_group(model, read, write)?;
        self.check_recovery()?;
        self.check_protection()?;
        if !(1..=100).contains(&command.max_items)
            || !(1..=command.max_items).contains(&command.min_items)
            || !(1..=100).contains(&query.page.max_page_size)
            || !(1..=query.page.max_page_size).contains(&query.page.default_page_size)
        {
            return Err((app, "分页和更新须各自声明有效上限"));
        }
        if query.page.span != read.execute
            || invalid_order_span(&query.order_by, &read.span, &read.execute).is_some()
            || query.filters.len() != 2
            || query.projection.len() != 2
            || query.protected_inputs.len() != 2
            || command.set.len() != 2
            || command.protected_inputs.len() != 2
        {
            return Err((app, "两列须各有一次精确筛选、脱敏输出及原项更新"));
        }
        let [unique] = model.unique.as_slice() else {
            return Err((&model.span, "须明确声明一个非空受保护列的唯一组"));
        };
        let [member] = unique.fields.as_slice() else {
            return Err((&unique.span, "仅支持单列唯一组"));
        };
        if unique.predicate.is_some() || !model.indexes.is_empty() {
            return Err((&unique.span, "不支持附加条件或其他索引声明"));
        }

        let key = guard(model, &command.key, FieldKind::PrimaryKey)?;
        let version = guard(model, &command.version, FieldKind::Version)?;
        if version.id != format!("{}/version", model.id)
            || command.key.input == command.version.input
            || !uuid_v4(&model.id)
            || !uuid_v4(&key.id)
            || model.fields.len() != 6
            || [FieldKind::CreatedAt, FieldKind::UpdatedAt]
                .iter()
                .any(|kind| !model.fields.iter().any(|f| f.kind == *kind))
        {
            return Err((&command.span, "模型须仅含原主键、两列受保护文本和系统列"));
        }
        let resolve = |filter| resolve_column(model, query, command, filter, &member.field_id);
        let fields = [resolve(&query.filters[0])?, resolve(&query.filters[1])?];
        let [left, right] = &fields;
        if left.field.id == key.id
            || right.field.id == key.id
            || left.field.id == right.field.id
            || left.field.nullable == right.field.nullable
            || left.filter.input == right.filter.input
            || left.assignment.input == right.assignment.input
            || left.projection.name == right.projection.name
        {
            return Err((&model.span, "两列的身份、输入和脱敏输出须能分别核对"));
        }
        Ok(ProtectedPair {
            read,
            query,
            write,
            command,
            model,
            key,
            version,
            unique,
            fields,
        })
    }

    fn check_pair_group<'a>(
        &'a self,
        model: &Model,
        read: &Operation,
        write: &Operation,
    ) -> Result<(), Error<'a>> {
        let mut selected = self
            .assembly
            .groups
            .iter()
            .filter(|g| g.selected_at.is_some());
        let group = selected
            .next()
            .ok_or((&self.assembly.application.span, "缺少受保护操作集合"))?;
        if selected.next().is_some()
            || self.assembly.invalid_group_span().is_some()
            || group.module_id != model.module_id
            || group.members.len() != 2
            || read.id == write.id
        {
            return Err((&group.span, "受保护双根须来自同一原模块的一个集合"));
        }
        self.assembly.check_group_source(group)?;
        for (op, member) in self.operations.iter().zip(&group.members) {
            if op.module_id != model.module_id
                || op.id != member.id
                || op.name != member.name
                || op.span != member.declaration
                || op.access.is_some()
            {
                return Err((&op.span, "须直接选用原操作且不能声明访问例外"));
            }
        }
        Ok(())
    }
}

fn guard<'a>(
    model: &'a Model,
    assignment: &'a Assignment,
    kind: FieldKind,
) -> Result<&'a Field, Error<'a>> {
    model
        .fields
        .iter()
        .find(|f| {
            f.name == assignment.field
                && f.kind == kind
                && !f.nullable
                && assignment.input_constraint.is_none()
                && !assignment.input.is_empty()
        })
        .ok_or((&assignment.span, "更新须按原主键与旧版本匹配"))
}

// 输入名与公开别名均可独立变化。先定位筛选原列，再分别找同一列的声明。
fn resolve_column<'a>(
    model: &'a Model,
    query: &'a Query,
    command: &'a Command,
    filter: &'a Filter,
    unique_id: &str,
) -> Result<ProtectedColumn<'a>, Error<'a>> {
    let field = model
        .fields
        .iter()
        .find(|f| f.name == filter.field.field && f.sensitive.is_some())
        .ok_or((&filter.field.span, "须直接筛选受保护原列"))?;
    let unique = field.id == unique_id;
    let valid_role = if unique {
        !field.nullable && filter.required
    } else {
        field.nullable && !filter.required
    };
    if !uuid_v4(&field.id) || !valid_role || !matches!(field.max_length, Some(1..=4096)) {
        return Err((
            &filter.span,
            "仅支持必筛的非空唯一列和按输入存在性筛选的可空列",
        ));
    }
    let filter_input = query
        .protected_inputs
        .iter()
        .find(|i| i.field_id == field.id && i.input == filter.input)
        .ok_or((&filter.input_span, "缺少筛选原列的请求声明"))?;
    let projection = query
        .projection
        .iter()
        .find(|p| p.field.field == field.name && p.masked.is_some())
        .ok_or((&field.span, "缺少筛选原列的脱敏输出"))?;
    let assignment = command
        .set
        .iter()
        .find(|a| a.field == field.name)
        .ok_or((&field.span, "缺少筛选原列的更新赋值"))?;
    if assignment.input.is_empty()
        || assignment.input == command.key.input
        || assignment.input == command.version.input
    {
        return Err((&assignment.span, "更新须使用独立于主键和旧版本的原项输入"));
    }
    let write_input = command
        .protected_inputs
        .iter()
        .find(|i| i.field_id == field.id && i.input == assignment.input)
        .ok_or((&assignment.input_span, "缺少赋值原列的请求声明"))?;
    Ok(ProtectedColumn {
        field,
        filter,
        filter_input,
        projection,
        assignment,
        write_input,
    })
}
