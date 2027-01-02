use super::{
    Api, Database, Error, Result,
    db::{Bindings, Lease, TRANSACTION_TIME},
    decimal, input, keys, model, primary_key,
};
use nowui_ir::{
    Action, AggregateOrderKind, AggregateQuery, ApiPlan, Assignment, BoundedQuery, Command,
    CommandResult, Direction, Field, FieldDefault, FieldKind, FieldRef, KeyPredicate,
    MAX_SAFE_INTEGER, Model, Operation, Operator, OrderBy, Page, Projection, ReadBound, SourceSpan,
    TotalQuery, UniqueMatch, VariantCommand, quote_identifier as quote,
};
use serde_json::{Value, value::RawValue};
use std::collections::{HashMap, HashSet};

pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 63 && !name.contains('\0')
}

fn valid_page(op: &Operation, page: &Page) -> bool {
    op.service_calls.is_empty()
        && page.span == op.execute
        && op.span.file == op.execute.file
        && (1..=100).contains(&page.max_page_size)
        && (1..=page.max_page_size).contains(&page.default_page_size)
}

fn valid_projection(fields: &[Projection], extra: &[&str]) -> bool {
    let mut names = HashSet::new();
    (1..=32).contains(&fields.len())
        && fields
            .iter()
            .map(|p| p.name.as_str())
            .chain(extra.iter().copied())
            .all(|name| valid_name(name) && names.insert(name))
}

// 可空外键只能作为分页展示的关联路径，不能作为投影、排序或筛选的值。
fn value_field<'a>(table: &'a Model, name: &str) -> Result<&'a Field> {
    let column = super::field(table, name)?;
    if column.kind == FieldKind::Reference && column.nullable {
        return Err(Error::Plan);
    }
    Ok(column)
}

// 存在条件、分组键、预览合计和无分组总计只用本表非空列。
fn validate_direct(
    table: &Model,
    columns: &[&FieldRef],
    conditions: &[nowui_ir::Condition],
) -> Result<()> {
    let resolve = |source: &FieldRef| {
        if source.model != table.name || source.via.is_some() {
            return Err(Error::Plan);
        }
        super::field(table, &source.field)
    };
    for source in columns {
        if resolve(source)?.nullable {
            return Err(Error::Plan);
        }
    }
    for term in conditions {
        super::filter::comparison(resolve(&term.field)?, term)?;
    }
    Ok(())
}

fn validate_read(
    plan: &ApiPlan,
    op: &Operation,
    base: &Model,
    fields: &[Projection],
    order: &[OrderBy],
) -> Result<()> {
    let nullable_order = match &op.action {
        Action::Query(_) => true,
        Action::BoundedQuery(q) if op.service_calls.is_empty() => {
            matches!(q.bound, ReadBound::KeySet { .. } | ReadBound::Limit { .. })
        }
        _ => false,
    };
    let resolve = |source: &FieldRef| {
        if source.via.is_some() && !matches!(op.action, Action::Query(_)) {
            return Err(Error::Plan);
        }
        let table = model(plan, &source.model)?;
        let via = super::read::relation(base, table, source.via.as_deref())?;
        Ok((value_field(table, &source.field)?, via))
    };
    decimal::projection(fields, |source| Ok(resolve(source)?.0))?;
    for term in order {
        let (column, via) = resolve(&term.field)?;
        decimal::reject_non_projection(column)?;
        // 可空关联只用于展示。只有根分页和有界列表能按本表可空列排序。
        if column.kind == FieldKind::Boolean
            || via.is_some_and(|key| key.nullable || column.nullable)
            || column.nullable && !nullable_order
        {
            return Err(Error::Plan);
        }
    }
    Ok(())
}

// 根操作负责授权和事务。直接操作使用本模块的模型，跨包调用只使用提供方的模型。
fn action_model<'a>(plan: &'a ApiPlan, op: &Operation, name: &str) -> Result<&'a Model> {
    let table = model(plan, name)?;
    let same_module = table.module_id == op.module_id;
    let valid = if op.service_calls.is_empty() {
        same_module
    } else {
        !same_module
            && op
                .service_calls
                .iter()
                .all(|call| call.module_id == table.module_id)
    };
    if !valid {
        return Err(Error::Plan);
    }
    Ok(table)
}

fn validate_versioned_batch(
    table: &Model,
    min: u32,
    max: u32,
    key: &Assignment,
    version: &Assignment,
) -> Result<()> {
    if !(1..=input::MAX_ITEMS as u32).contains(&max)
        || !(1..=max).contains(&min)
        || primary_key(table)?.name != key.field
        || super::field(table, &version.field)?.kind != FieldKind::Version
        || key.input.is_empty()
        || version.input.is_empty()
        || key.input == version.input
        || key.input_constraint.is_some()
        || version.input_constraint.is_some()
    {
        return Err(Error::Plan);
    }
    Ok(())
}

fn validate_unique_group(
    table: &Model,
    matches: &[UniqueMatch],
    predicate: Option<&KeyPredicate>,
    group_span: &SourceSpan,
) -> Result<()> {
    if !(1..=32).contains(&matches.len()) {
        return Err(Error::Plan);
    }
    if let Some(column) = keys::null_field(table, predicate)? {
        decimal::reject_non_projection(column)?;
    }
    let mut ids = HashSet::new();
    for key in matches {
        let field = keys::by_id(table, &key.field_id)?;
        if field.kind != FieldKind::Reference
            || field.nullable
            || field.name != key.input
            || !valid_name(&key.input)
            || !ids.insert(&field.id)
        {
            return Err(Error::Plan);
        }
    }
    // 等值条件可交换顺序。若两组仅键序不同，也不能凭源码位置任选一组。
    let mut groups = table.unique.iter().filter(|group| {
        group.fields.len() == ids.len()
            && group
                .fields
                .iter()
                .all(|member| ids.contains(&member.field_id))
            && keys::null_id(group.predicate.as_ref()) == keys::null_id(predicate)
    });
    let group = groups.next().ok_or(Error::Plan)?;
    let declaration = group.fields.iter().map(|member| &member.field_id);
    if groups.next().is_some()
        || !declaration.eq(matches.iter().map(|key| &key.field_id))
        || &group.span != group_span
    {
        return Err(Error::Plan);
    }
    Ok(())
}

fn validate_bound(plan: &ApiPlan, op: &Operation, query: &BoundedQuery) -> Result<()> {
    let table = action_model(plan, op, &query.model)?;
    let pk = primary_key(table)?;
    if !valid_name(&query.result)
        || !valid_projection(&query.projection, &[])
        || query.order_by.len() > 32
        || !op.service_calls.is_empty() && !matches!(query.bound, ReadBound::KeySet { .. })
        || !query.valid_on_missing(&op.span, &op.execute, &op.service_calls)
    {
        return Err(Error::Plan);
    }
    // 要求命中时 valid_on_missing 已核过整段 where。可空单行和集合也要核对唯一键来源。
    if query.on_missing.is_none() {
        query
            .bound
            .check_unique_spans(&op.span, &op.execute)
            .map_err(|_| Error::Plan)?;
    }
    let last = query.order_by.last();
    let declaration = op
        .service_calls
        .last()
        .map_or(&op.span, |call| &call.declaration);
    if last.is_some_and(|term| term.field.field != pk.name)
        || nowui_ir::invalid_order_span(&query.order_by, declaration, &op.execute).is_some()
    {
        return Err(Error::Plan);
    }
    let capacity = |required| {
        query
            .result_max_items
            .is_some_and(|n| (required..=input::MAX_ITEMS as u32).contains(&n))
    };
    // 排序不能借用同一次集合筛选的位置。
    let before_order = |site: &SourceSpan| {
        query.order_by.first().is_none_or(|first| {
            site.file == declaration.file
                && declaration.end <= site.start
                && site.start < site.end
                && site.end <= first.span.start
        })
    };
    let valid = match &query.bound {
        ReadBound::One { key } => {
            key.field == pk.name
                && key.input_constraint.is_none()
                && valid_name(&key.input)
                && last.is_none()
                && query.result_max_items.is_none()
        }
        ReadBound::UniqueOne {
            keys,
            predicate,
            group_span,
            ..
        } => {
            validate_unique_group(table, keys, predicate.as_ref(), group_span)?;
            last.is_none() && query.result_max_items.is_none()
        }
        ReadBound::KeySet {
            key,
            min_items,
            max_items,
        } => {
            key.field == pk.name
                && key.input_constraint.is_none()
                && valid_name(&key.input)
                && before_order(&key.span)
                && before_order(&key.input_span)
                && *max_items > 0
                && min_items <= max_items
                && capacity(*max_items)
        }
        ReadBound::UniqueSet {
            items,
            min_items,
            max_items,
            keys,
            group_span,
            where_span,
            ..
        } => {
            validate_unique_group(table, keys, None, group_span)?;
            keys.len() >= 2
                && before_order(where_span)
                && valid_name(items)
                && *max_items > 0
                && min_items <= max_items
                && capacity(*max_items)
                && matches!(query.order_by.as_slice(), [term] if term.direction == Direction::Asc)
        }
        ReadBound::Limit { limit, span } => {
            last.is_some_and(|term| term.field.span.end <= span.start)
                && span.file == op.execute.file
                && span.start < span.end
                && span.end <= op.execute.start
                && *limit > 0
                && capacity(*limit)
        }
    };
    if !valid {
        return Err(Error::Plan);
    }
    validate_read(plan, op, table, &query.projection, &query.order_by)
}

// 当前命令只交付直接取自目标行的主键，更新还须交付同一行的实际新版本。
fn validate_result(
    table: &Model,
    result: &CommandResult,
    required: u32,
    version: Option<&str>,
) -> Result<()> {
    if !valid_name(&result.name)
        || !(required..=input::MAX_ITEMS as u32).contains(&result.max_items)
        || !valid_projection(&result.projection, &[])
    {
        return Err(Error::Plan);
    }
    let key = primary_key(table)?;
    let direct =
        |reference: &nowui_ir::FieldRef| reference.model == table.name && reference.via.is_none();
    if key.nullable || result.projection.iter().any(|p| !direct(&p.field)) {
        return Err(Error::Plan);
    }
    let fields = &result.projection;
    let valid = match (version, &result.order_by, &result.read_back) {
        (None, None, None) => {
            matches!(fields.as_slice(), [id] if id.name == key.name && id.field.field == key.name)
        }
        (Some(version), Some(order), Some(_)) => {
            fields.len() == 2
                && fields.iter().any(|p| p.field.field == key.name)
                && fields.iter().any(|p| p.field.field == version)
                && !super::field(table, version)?.nullable
                && direct(&order.field)
                && order.field.field == key.name
                && order.direction == Direction::Asc
        }
        _ => false,
    };
    if !valid {
        return Err(Error::Plan);
    }
    Ok(())
}

fn validate_update(plan: &ApiPlan, op: &Operation, cmd: &Command) -> Result<()> {
    let target = action_model(plan, op, &cmd.model)?;
    validate_versioned_batch(target, cmd.min_items, cmd.max_items, &cmd.key, &cmd.version)?;
    if cmd.items.is_empty()
        || !(1..=32).contains(&cmd.set.len())
        || cmd.set.iter().any(|item| item.input.is_empty())
        || !op.service_calls.is_empty() && cmd.recovery.is_some()
    {
        return Err(Error::Plan);
    }
    if cmd.precondition.is_some()
        && (!matches!(op.action, Action::Command(_))
            || !op.service_calls.is_empty()
            || cmd.recovery.is_some()
            || cmd.result.is_some()
            || cmd
                .invalid_precondition_span(&op.span, &op.execute)
                .is_some())
    {
        return Err(Error::Plan);
    }
    if let Some(result) = &cmd.result {
        if !op.service_calls.is_empty() || cmd.recovery.is_some() {
            return Err(Error::Plan);
        }
        validate_result(target, result, cmd.max_items, Some(&cmd.version.field))?;
    }
    super::write::validate(target, cmd)
}

fn validate_variant(plan: &ApiPlan, op: &Operation, spec: &VariantCommand) -> Result<()> {
    let [matched, other] = &spec.branches;
    if !op.service_calls.is_empty()
        || spec.source.is_empty()
        || spec.tag.is_empty()
        || matched.name == other.name
        || matched.command.model != other.command.model
        || matched.command.items != other.command.items
        || matched.command.items == spec.tag
    {
        return Err(Error::Plan);
    }
    for branch in &spec.branches {
        let cmd = &branch.command;
        // 单列赋值配合每项至少写一列的检查，使本支赋值必填。其他命令仍可增量更新。
        if branch.name.is_empty()
            || branch.name == "__proto__"
            || cmd.recovery.is_some()
            || cmd.result.is_some()
            || cmd.set.len() != 1
        {
            return Err(Error::Plan);
        }
        validate_update(plan, op, cmd)?;
    }
    Ok(())
}

fn validate_total(plan: &ApiPlan, op: &Operation, q: &TotalQuery) -> Result<()> {
    let table = action_model(plan, op, &q.model)?;
    if !op.service_calls.is_empty()
        || !valid_name(&q.result)
        || !valid_name(&q.count_name)
        || !valid_name(&q.sum_name)
        || q.count_name == q.sum_name
        || q.result_min_items != 1
        || q.result_max_items != 1
        || !(1..=64).contains(&q.conditions.len())
        || q.invalid_span(&op.span, &op.execute).is_some()
        || super::field(table, &q.sum.field)?.kind != FieldKind::Integer
    {
        return Err(Error::Plan);
    }
    validate_direct(table, &[&q.sum], &q.conditions)
}

fn validate_aggregate(plan: &ApiPlan, op: &Operation, q: &AggregateQuery) -> Result<()> {
    let table = action_model(plan, op, &q.model)?;
    let aggregate = &q.aggregate;
    let mut names = HashSet::new();
    let aliases = [&q.key_name, &aggregate.count_name, &aggregate.sum_name];
    if !op.service_calls.is_empty()
        || !valid_name(&q.result)
        || q.extrema.len() > 32 - aliases.len()
        || q.invalid_extremum_span().is_some()
        || !aliases
            .into_iter()
            .chain(q.extrema.iter().map(|item| &item.name))
            .all(|name| valid_name(name) && names.insert(name))
        || !(1..=64).contains(&q.conditions.len())
        || nowui_ir::invalid_predicate_span(&q.conditions).is_some()
        || !(1..=100).contains(&q.limit)
        || !(q.limit..=100).contains(&q.result_max_items)
    {
        return Err(Error::Plan);
    }

    validate_direct(table, &[&aggregate.key], &q.conditions)?;
    let key = super::field(table, &aggregate.key.field)?;
    if key.kind != FieldKind::Reference {
        return Err(Error::Plan);
    }
    action_model(plan, op, key.references.as_deref().ok_or(Error::Plan)?)?;

    let extrema = q.extrema.iter().map(|item| &item.field);
    for source in std::iter::once(&aggregate.sum).chain(extrema) {
        if source.model != table.name
            || source.via.is_some()
            || super::field(table, &source.field)?.kind != FieldKind::Integer
        {
            return Err(Error::Plan);
        }
    }

    let [total_order, key_order] = &q.order_by;
    if total_order.kind != AggregateOrderKind::Sum
        || total_order.direction != Direction::Desc
        || key_order.kind != AggregateOrderKind::Key
        || key_order.direction != Direction::Asc
    {
        return Err(Error::Plan);
    }
    Ok(())
}

fn validate_values(field: &Field) -> Result<()> {
    if field.kind == FieldKind::Integer {
        if field.min.is_some_and(|min| min < -MAX_SAFE_INTEGER)
            || field.max.is_some_and(|max| max > MAX_SAFE_INTEGER)
            || input::integer_range(field).is_empty()
        {
            return Err(Error::Plan);
        }
    } else if field.min.is_some() || field.max.is_some() {
        return Err(Error::Plan);
    }
    match &field.default {
        None => {}
        Some(FieldDefault::Null) if field.nullable && field.kind != FieldKind::Reference => {}
        Some(FieldDefault::Boolean(_)) if field.kind == FieldKind::Boolean => {}
        Some(FieldDefault::Integer(n))
            if field.kind == FieldKind::Integer && input::integer_range(field).contains(n) => {}
        Some(FieldDefault::Text(value))
            if field.kind == FieldKind::Text && field.sensitive.is_none() =>
        {
            let Some(max @ 1..=4096) = field.max_length else {
                return Err(Error::Plan);
            };
            if !input::valid_text(value, max) {
                return Err(Error::Plan);
            }
        }
        _ => return Err(Error::Plan),
    }
    if field.kind == FieldKind::Enum {
        if field.enum_values.is_empty() {
            return Err(Error::Plan);
        }
        let mut keys = HashSet::new();
        for value in &field.enum_values {
            if value.key.is_empty() || value.key.contains('\0') || !keys.insert(&value.key) {
                return Err(Error::Plan);
            }
        }
    } else if !field.enum_values.is_empty() {
        return Err(Error::Plan);
    }
    if field.max_length.is_some() && field.kind != FieldKind::Text
        || field.references.is_some() && field.kind != FieldKind::Reference
    {
        return Err(Error::Plan);
    }
    Ok(())
}

// 系统列有固定的身份、次序和物理映射。不能把普通瞬时字段当成系统列。
fn validate_system_fields(table: &Model) -> Result<()> {
    let Some((business, system)) = table.fields.split_last_chunk::<3>() else {
        return Err(Error::Plan);
    };
    if business.iter().any(|f| f.kind.is_system()) {
        return Err(Error::Plan);
    }
    let expected = [
        (FieldKind::Version, "version", "version"),
        (FieldKind::CreatedAt, "createdAt", "created_at"),
        (FieldKind::UpdatedAt, "updatedAt", "updated_at"),
    ];
    for (field, (kind, name, column)) in system.iter().zip(expected) {
        if field.kind != kind
            || field.name != name
            || field.column != column
            || field.id != format!("{}/{name}", table.id)
            || field.span != table.span
            || field.nullable
            || field.default.is_some()
        {
            return Err(Error::Plan);
        }
    }
    Ok(())
}

pub fn validate(plan: &ApiPlan, collection: Option<&super::CollectionVersion>) -> Result<()> {
    // 普通入口只有静态操作授权，例外根只能由独立受信宿主裁决。
    if plan.has_access_exceptions() {
        return Err(Error::Plan);
    }
    validate_structure(plan, collection)
}

pub(super) fn validate_structure(
    plan: &ApiPlan,
    collection: Option<&super::CollectionVersion>,
) -> Result<()> {
    if plan.requires_protection() {
        return Err(Error::Plan);
    }
    validate_members(plan, collection, false)
}

#[cfg(feature = "security-openssl")]
pub(super) fn validate_protected_pair(plan: &ApiPlan) -> Result<nowui_ir::ProtectedPair<'_>> {
    let pair = plan.protected_pair().map_err(|_| Error::Plan)?;
    // 配对只证明原列用途。创建物理表前还须核对列名、系统列、输入和写入约束。
    validate_members(plan, None, false)?;
    Ok(pair)
}

#[cfg(feature = "security-openssl")]
pub(super) fn validate_page(
    plan: &ApiPlan,
    page: &Operation,
    approved: Option<nowui_ir::AccessMode>,
) -> Result<()> {
    plan.check_access().map_err(|_| Error::Plan)?;
    if page.access.as_ref().map(|a| a.mode) != approved
        || plan
            .operations
            .iter()
            .any(|op| op.id != page.id && op.access.is_some())
    {
        return Err(Error::Plan);
    }
    validate_members(plan, None, true)
}

fn validate_members(
    plan: &ApiPlan,
    collection: Option<&super::CollectionVersion>,
    mixed: bool,
) -> Result<()> {
    if plan.check_recovery().is_err()
        || plan.check_protection().is_err()
        || plan.assembly.invalid_group_span().is_some()
    {
        return Err(Error::Plan);
    }
    let mut operations = HashSet::new();
    let mut selected = HashMap::new();
    for group in plan
        .assembly
        .groups
        .iter()
        .filter(|g| g.selected_at.is_some())
    {
        for member in &group.members {
            let key = (&group.module_id, &member.id);
            if selected.insert(key, member).is_some() {
                return Err(Error::Plan);
            }
        }
    }
    if plan.build_id.is_empty()
        || plan.models.is_empty()
        || selected.is_empty()
        || selected.len() != plan.operations.len()
    {
        return Err(Error::Plan);
    }
    // 行授权按名称定位模型。先登记全部归属，外键才能引用自身或后声明的同模块模型。
    let mut model_modules = HashMap::new();
    for table in &plan.models {
        if table.name.is_empty()
            || table.module_id.is_empty()
            || model_modules
                .insert(&table.name, &table.module_id)
                .is_some()
        {
            return Err(Error::Plan);
        }
    }
    let mut model_ids = HashSet::new();
    let mut physical_tables = HashSet::new();
    let mut field_ids = HashSet::new();
    for table in &plan.models {
        if table.id.is_empty()
            || !model_ids.insert(&table.id)
            || !physical_tables.insert(&table.table)
            || !valid_name(&table.table)
            || table.fields.len() > 64
        {
            return Err(Error::Plan);
        }
        let mut columns = HashSet::new();
        let mut names = HashSet::new();
        let mut primary = None;
        for column in &table.fields {
            validate_values(column)?;
            decimal::validate_field(table, column)?;
            if column.id.is_empty()
                || !field_ids.insert(&column.id)
                || !names.insert(&column.name)
                || !columns.insert(&column.column)
                || !valid_name(&column.column)
                || column.max_length.is_some_and(|n| n > 4096)
            {
                return Err(Error::Plan);
            }
            match column.kind {
                FieldKind::PrimaryKey => {
                    if column.nullable || primary.is_some() {
                        return Err(Error::Plan);
                    }
                    primary = Some(column);
                }
                FieldKind::Reference => {
                    let target = column.references.as_ref().ok_or(Error::Plan)?;
                    if model_modules.get(target).copied() != Some(&table.module_id) {
                        return Err(Error::Plan);
                    }
                }
                _ => {}
            }
        }
        validate_system_fields(table)?;
        keys::validate(table, primary.ok_or(Error::Plan)?)?;
    }
    // 逐根核对锁调用和跨包转交，包含不允许附加锁的普通操作。
    plan.check_service_locks().map_err(|_| Error::Plan)?;
    for op in &plan.operations {
        let member = selected.get(&(&op.module_id, &op.id)).ok_or(Error::Plan)?;
        if !operations.insert(&op.id) || member.name != op.name || member.declaration != op.span {
            return Err(Error::Plan);
        }
        match &op.action {
            Action::Authentication(_) if mixed => (),
            Action::Authentication(_) => return Err(Error::Plan),
            Action::CollectionQuery(_) | Action::CollectionSave(_) => {
                let query = if matches!(op.action, Action::CollectionSave(_)) {
                    plan.collection_save_relation(op)
                } else {
                    plan.collection_relation(op)
                }
                .map_err(|_| Error::Plan)?;
                let protected = collection.ok_or(Error::Plan)?.relation(plan)?;
                // 字段永久身份已在整个计划中核过唯一性，须命中同一实际关系。
                if query.foreign.id != protected.foreign.id {
                    return Err(Error::Plan);
                }
            }
            Action::AggregateQuery(q) => validate_aggregate(plan, op, q)?,
            Action::TotalQuery(q) => validate_total(plan, op, q)?,
            Action::BoundedQuery(q) => validate_bound(plan, op, q)?,
            Action::Query(q) => {
                let parent = action_model(plan, op, &q.model)?;
                let last = &q.order_by.last().ok_or(Error::Plan)?.field;
                if !valid_page(op, &q.page)
                    || !valid_projection(&q.projection, &[])
                    || q.order_by.len() > 32
                    || last.via.is_some()
                    || last.model != parent.name
                    || last.field != primary_key(parent)?.name
                    || nowui_ir::invalid_order_span(&q.order_by, &op.span, &op.execute).is_some()
                    // 请求对象的 64 个键中为页码和页长保留两个。
                    || q.filters.len() > 62
                    || q.invalid_filter_span(&op.span).is_some()
                {
                    return Err(Error::Plan);
                }
                validate_read(plan, op, parent, &q.projection, &q.order_by)?;
                // 同一输入只消费一次，不能被分页或另一个筛选先取走而跳过限制。
                let mut inputs = HashSet::from(["pageIndex", "pageSize", "cursor"]);
                for filter in &q.filters {
                    if !valid_name(&filter.input) || !inputs.insert(filter.input.as_str()) {
                        return Err(Error::Plan);
                    }
                    let source = model(plan, &filter.field.model)?;
                    let via = super::read::relation(parent, source, filter.field.via.as_deref())?;
                    let column = value_field(source, &filter.field.field)?;
                    decimal::reject_non_projection(column)?;
                    input::validate_constraint(column, filter.input_constraint.as_deref())?;
                    if via.is_some_and(|key| key.nullable)
                        || filter.operator == Operator::Includes && column.kind != FieldKind::Text
                    {
                        return Err(Error::Plan);
                    }
                    // 必填或可空筛选只支持本模型直接等值。
                    if (filter.required || column.nullable)
                        && (via.is_some() || filter.operator != Operator::Equal)
                    {
                        return Err(Error::Plan);
                    }
                }
                // 可选筛选和各次关联存在共用条件预算。每组至少需要一个条件。
                let mut remaining = 64 - q.filters.len();
                for predicate in &q.exists {
                    let child = action_model(plan, op, &predicate.foreign_key.model)?;
                    if !(1..=remaining).contains(&predicate.conditions.len())
                        || nowui_ir::invalid_predicate_span(&predicate.conditions).is_some()
                    {
                        return Err(Error::Plan);
                    }
                    validate_direct(child, &[&predicate.foreign_key], &predicate.conditions)?;
                    remaining -= predicate.conditions.len();
                }
            }
            Action::GroupedQuery(q) => {
                let extra = [
                    q.aggregate.count_name.as_str(),
                    &q.aggregate.sum_name,
                    &q.preview.items_name,
                    &q.preview.has_more_name,
                ];
                if !valid_page(op, &q.page)
                    || !valid_projection(&q.projection, &extra)
                    || !valid_projection(&q.preview.projection, &[])
                    || !(1..=100).contains(&q.preview.limit)
                    || !(1..=64).contains(&q.conditions.len())
                    || nowui_ir::invalid_predicate_span(&q.conditions).is_some()
                    || q.order_by.len() != 1
                    || !(1..=32).contains(&q.preview.order_by.len())
                    || !nowui_ir::valid_declared_error(&q.missing_error)
                {
                    return Err(Error::Plan);
                }
                let parent = model(plan, &q.model)?;
                let child = model(plan, &q.child_model)?;
                validate_read(plan, op, parent, &q.projection, &q.order_by)?;
                validate_read(plan, op, child, &q.preview.projection, &q.preview.order_by)?;
                validate_direct(
                    child,
                    &[
                        &q.foreign_key,
                        &q.aggregate.key,
                        &q.preview.key,
                        &q.aggregate.sum,
                    ],
                    &q.conditions,
                )?;
                if super::field(child, &q.aggregate.sum.field)?.kind != FieldKind::Integer {
                    return Err(Error::Plan);
                }
            }
            Action::Create(c) => {
                if !op.service_calls.is_empty() {
                    return Err(Error::Plan);
                }
                let parent = action_model(plan, op, &c.parent.model)?;
                action_model(plan, op, &c.child.model)?;
                validate_result(parent, &c.result, c.parent.max_items, None)?;
                super::create::validate(plan, c)?;
            }
            Action::Delete(c) => {
                if op.service_calls.is_empty() && op.span.file != op.execute.file
                    || c.items.is_empty()
                {
                    return Err(Error::Plan);
                }
                let target = action_model(plan, op, &c.model)?;
                validate_versioned_batch(target, c.min_items, c.max_items, &c.key, &c.version)?;
            }
            Action::Command(c) => validate_update(plan, op, c)?,
            Action::VariantCommand(v) => validate_variant(plan, op, v)?,
        }
    }
    if plan.collection_capacity_conflict().is_some() {
        return Err(Error::Plan);
    }
    Ok(())
}

// CHECK 不能使用绑定参数。只引用已经校验的声明键，按键排序消除源码重排差异。
fn enum_literals(mut keys: Vec<&str>) -> String {
    keys.sort_unstable();
    keys.into_iter()
        .map(postgres_protocol::escape::escape_literal)
        .collect::<Vec<_>>()
        .join(", ")
}

pub(super) fn definition(field: &Field) -> Result<String> {
    let name = quote(&field.column);
    let kind = match field.kind {
        FieldKind::Text => format!(
            "text CHECK (char_length({name}) <= {})",
            field.max_length.ok_or(Error::Plan)?
        ),
        FieldKind::PrimaryKey | FieldKind::Reference => {
            let primary = if field.kind == FieldKind::PrimaryKey {
                " PRIMARY KEY"
            } else {
                ""
            };
            format!("uuid{primary}")
        }
        FieldKind::Integer => {
            let (min, max) = input::integer_range(field).into_inner();
            format!("bigint CHECK ({name} BETWEEN {min} AND {max})")
        }
        FieldKind::Int64 => "bigint".to_owned(),
        FieldKind::Currency => format!(r#"text COLLATE "C" CHECK ({name} ~ '^[A-Z]{{3}}$')"#),
        FieldKind::Decimal => {
            let spec = field.decimal.as_ref().ok_or(Error::Plan)?;
            let integer_digits = spec.precision.checked_sub(spec.scale).ok_or(Error::Plan)?;
            // numeric(p,s) 会先舍入。改由 CHECK 检查原值的小数位和有限范围。
            let scale = spec.scale;
            format!(
                "numeric CHECK (scale({name}) = {scale} AND abs({name}) < '1e{integer_digits}'::numeric)"
            )
        }
        FieldKind::Enum => {
            let literals =
                enum_literals(field.enum_values.iter().map(|v| v.key.as_str()).collect());
            format!(r#"text COLLATE "C" CHECK ({name} IN ({literals}))"#)
        }
        FieldKind::DateOnly => {
            format!("date CHECK ({name} BETWEEN DATE '0001-01-01' AND DATE '9999-12-31')")
        }
        FieldKind::TimeOnly => {
            format!("time(6) without time zone CHECK ({name} < TIME '24:00:00')")
        }
        FieldKind::LocalDateTime => format!(
            "timestamp(6) without time zone CHECK ({name} BETWEEN
                TIMESTAMP '0001-01-01 00:00:00' AND TIMESTAMP '9999-12-31 23:59:59.999999')"
        ),
        FieldKind::Instant | FieldKind::CreatedAt | FieldKind::UpdatedAt => format!(
            "timestamptz(6) CHECK ({name} >= TIMESTAMPTZ '0001-01-01 00:00:00+00'
                AND {name} <= TIMESTAMPTZ '9999-12-31 23:59:59.999999+00')"
        ),
        FieldKind::Version => format!("bigint DEFAULT 1 CHECK ({name} > 0)"),
        FieldKind::Boolean => "boolean".to_owned(),
    };
    let default = match (field.kind, &field.default) {
        (FieldKind::CreatedAt | FieldKind::UpdatedAt, _) => format!(" DEFAULT {TRANSACTION_TIME}"),
        (_, Some(FieldDefault::Integer(n))) => format!(" DEFAULT {n}"),
        (_, Some(FieldDefault::Boolean(b))) => format!(" DEFAULT {b}"),
        (_, Some(FieldDefault::Null)) => " DEFAULT NULL".into(),
        (_, Some(FieldDefault::Text(value))) => {
            format!(
                " DEFAULT {}",
                postgres_protocol::escape::escape_literal(value)
            )
        }
        (_, None) => String::new(),
    };
    let required = if field.nullable { "" } else { " NOT NULL" };
    Ok(format!("{name} {kind}{default}{required}"))
}

fn table_sql(table: &Model) -> Result<String> {
    let mut fields = table
        .fields
        .iter()
        .map(definition)
        .collect::<Result<Vec<_>>>()?;
    let name = quote(&table.table);
    let mut indexes = Vec::new();
    for group in &table.unique {
        let columns = keys::columns(table, group)?;
        if let Some(field) = keys::null_field(table, group.predicate.as_ref())? {
            let column = quote(&field.column);
            indexes.push(format!(
                "CREATE UNIQUE INDEX ON {name} ({columns}) WHERE {column} IS NULL"
            ));
        } else {
            fields.push(format!("UNIQUE ({columns})"));
        }
    }
    for group in &table.indexes {
        indexes.push(format!(
            "CREATE INDEX ON {name} ({})",
            keys::columns(table, group)?
        ));
    }
    let mut sql = format!("CREATE TABLE {name} ({})", fields.join(", "));
    for index in indexes {
        sql.push_str("; ");
        sql.push_str(&index);
    }
    Ok(sql)
}

fn seed_statement(table: &Model, rows: &RawValue) -> Result<(String, Bindings)> {
    let items: Vec<&RawValue> = serde_json::from_str(rows.get()).map_err(|_| Error::Input)?;
    if items.len() > 4096 {
        return Err(Error::Limit);
    }
    // 隔离样本可指定起始版本。两列时间必须由数据库产生，传入时会留下未知键。
    let fields: Vec<_> = table
        .fields
        .iter()
        .filter(|f| !matches!(f.kind, FieldKind::CreatedAt | FieldKind::UpdatedAt))
        .collect();
    let mut columns = vec![Vec::new(); fields.len()];
    for row in items {
        let input::Object(mut values) = input::object(row.get())?;
        for (i, field) in fields.iter().enumerate() {
            let raw = values.remove(&field.name).ok_or(Error::Input)?;
            columns[i].push(input::value(field, raw)?);
        }
        if !values.is_empty() {
            return Err(Error::Input);
        }
    }
    let mut bindings = Bindings::default();
    let mut params = Vec::new();
    for (field, values) in fields.iter().zip(columns.iter()) {
        let refs: Vec<&Value> = values.iter().collect();
        params.push(bindings.array(field, &refs)?);
    }
    let names: Vec<_> = fields.iter().map(|f| quote(&f.column)).collect();
    let sql = format!(
        "INSERT INTO {} ({}) SELECT * FROM unnest({})",
        quote(&table.table),
        names.join(", "),
        params.join(", ")
    );
    Ok((sql, bindings))
}

// 仅独立所有者初始化时使用。普通表沿用读、更新和保护表锁资格；
// 插入与删除只授予本次装配已有相应用途的表。
pub(super) fn writer_grants(plan: &ApiPlan, writer: &str) -> Result<String> {
    use nowui_ir::ModelWrite;
    let writer = quote(writer);
    let mut sql = format!("GRANT SELECT ON __nowui_build TO {writer};");
    for table in &plan.models {
        let mut insert = false;
        let mut delete = false;
        for (_, site) in plan
            .model_writes(&table.module_id, &table.id)
            .ok_or(Error::Plan)?
        {
            match site {
                ModelWrite::CreateParent(_) | ModelWrite::CreateChild(_) => insert = true,
                ModelWrite::Delete(_) => delete = true,
                ModelWrite::Update(_) | ModelWrite::Variant(_) => {}
                ModelWrite::CollectionInsert(_) | ModelWrite::CollectionDelete(_) => {
                    return Err(Error::Plan);
                }
            }
        }
        sql.push_str("GRANT SELECT, UPDATE");
        if insert {
            sql.push_str(", INSERT");
        }
        if delete {
            sql.push_str(", DELETE");
        }
        sql.push_str(&format!(" ON {} TO {writer};", quote(&table.table)));
    }
    Ok(sql)
}

impl Api {
    /// 仅供隔离验收显式调用。一次事务内初始化空 schema，已有对象不得覆盖。
    pub async fn initialize(&self, fixtures: &str, owner: Option<Database>) -> Result<()> {
        self.initialize_schema(fixtures, owner, None)
            .await
            .map(|_| ())
    }

    pub(super) async fn initialize_schema(
        &self,
        fixtures: &str,
        owner: Option<Database>,
        receipt: Option<super::receipt_installation::Installation<'_>>,
    ) -> Result<Option<String>> {
        if (self.collection_version.is_some() || receipt.is_some() || self.page_tables.is_some())
            && owner.is_none()
        {
            return Err(Error::Plan);
        }
        let input::Object(mut rows) = input::object(fixtures)?;
        // 混合计划的其他模型可以省略或明确为空，不能借种子写入认证资料。
        if let Some(tables) = &self.page_tables {
            for m in &self.plan.models {
                if !tables.contains(&m.id)
                    && let Some(raw) = rows.remove(&m.name)
                    && serde_json::from_str::<[(); 0]>(raw.get()).is_err()
                {
                    return Err(Error::Input);
                }
            }
        }
        let mut conn = Lease::acquire(&self.pool).await?;
        let mut admin;
        let client: &mut tokio_postgres::Client = if let Some(owner) = &owner {
            admin = owner.owner(&self.target).await?;
            &mut admin
        } else {
            conn.client()
        };
        let tx = client.transaction().await?;
        if let Some(owner) = &owner {
            self.target.verify_owner(tx.client(), owner.user()).await?;
        }
        tx.batch_execute("CREATE TABLE __nowui_build (build_id text PRIMARY KEY, target text NOT NULL, objects jsonb NOT NULL)")
            .await?;
        for table in self.storage_models() {
            tx.batch_execute(&table_sql(table)?).await?;
            let (sql, bindings) =
                seed_statement(table, rows.remove(&table.name).ok_or(Error::Input)?)?;
            tx.query_typed(&sql, &bindings.params()).await?;
        }
        if !rows.is_empty() {
            return Err(Error::Input);
        }
        // 所有表建好后再核对外键，避免依赖声明顺序。
        for table in self.storage_models() {
            for fk in table
                .fields
                .iter()
                .filter(|f| f.kind == FieldKind::Reference)
            {
                let target = model(&self.plan, fk.references.as_deref().ok_or(Error::Plan)?)?;
                let sql = format!(
                    "ALTER TABLE {} ADD FOREIGN KEY ({}) REFERENCES {} ({})",
                    quote(&table.table),
                    quote(&fk.column),
                    quote(&target.table),
                    quote(&primary_key(target)?.column)
                );
                tx.batch_execute(&sql).await?;
            }
        }
        if let Some(scope) = &self.collection_version {
            tx.batch_execute(&scope.install(&self.plan, &self.target.schema, &self.target.user)?)
                .await?;
        } else if self.page_tables.is_some() {
            let writer = quote(&self.target.user);
            let mut sql = format!("GRANT SELECT ON __nowui_build TO {writer};");
            for m in self.storage_models() {
                sql.push_str(&format!(
                    "GRANT SELECT, MAINTAIN ON {} TO {writer};",
                    quote(&m.table)
                ));
            }
            tx.batch_execute(&sql).await?;
        } else if owner.is_some() {
            tx.batch_execute(&writer_grants(&self.plan, &self.target.user)?)
                .await?;
        }
        let installation = if let Some(install) = receipt {
            tx.batch_execute(&install.ddl).await?;
            if let Some(review) = install.review {
                let complete: bool = tx
                    .query_one(
                        include_str!("write/authorization/receipt/workflow/seed.sql"),
                        &[review],
                    )
                    .await?
                    .try_get(0)?;
                if !complete {
                    return Err(Error::Protection);
                }
            }
            Some(
                self.receipt_installation(&tx, install.review.is_some())
                    .await?,
            )
        } else {
            None
        };
        self.record_deployment(&tx, owner.is_some()).await?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        conn.release();
        Ok(installation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nowui_ir::{InputConstraint, SourceSpan};

    #[test]
    fn page_limits_belong_to_the_executing_call() {
        let site = serde_json::json!({"file":"query.ts","start":10,"end":14});
        let mut op: Operation = serde_json::from_value(serde_json::json!({
            "moduleId":"m","id":"q","name":"list",
            "span":{"file":"query.ts","start":0,"end":4},"execute":site,
            "action":{"kind":"query","model":"T","projection":[],"orderBy":[],"filters":[],
                "page":{"defaultPageSize":1,"maxPageSize":2,"span":site}}
        }))
        .unwrap();
        let Action::Query(query) = &op.action else {
            unreachable!()
        };
        assert!(valid_page(&op, &query.page));
        op.execute.start += 1;
        assert!(!valid_page(&op, &query.page));
        op.execute.start -= 1;
        op.span.file = "other.ts".into();
        assert!(!valid_page(&op, &query.page));
    }

    fn counter() -> Field {
        Field {
            id: "counter".into(),
            name: "counter".into(),
            column: "counter".into(),
            kind: FieldKind::Integer,
            min: Some(-8),
            max: Some(12),
            nullable: true,
            default: Some(FieldDefault::Integer(0)),
            sensitive: None,
            max_length: None,
            references: None,
            decimal: None,
            enum_values: vec![],
            span: SourceSpan {
                file: "model.ts".into(),
                start: 0,
                end: 1,
            },
        }
    }

    #[test]
    fn nullable_reference_binds_null_without_dropping_an_array_entry() {
        use tokio_postgres::types::{FromSql, Type};
        use uuid::Uuid;

        let mut field = Field {
            kind: FieldKind::Reference,
            min: None,
            max: None,
            default: None,
            references: Some("Parent".into()),
            ..counter()
        };
        validate_values(&field).unwrap();
        let key = Uuid::from_u128(1);
        let value = Value::String(key.to_string());
        let mut bindings = Bindings::default();
        bindings.array(&field, &[&Value::Null, &value]).unwrap();
        let mut bytes = Default::default();
        let params = bindings.params();
        let (encoded, kind) = &params[0];
        assert_eq!(*kind, Type::UUID_ARRAY);
        encoded.to_sql_checked(kind, &mut bytes).unwrap();
        assert_eq!(
            Vec::<Option<Uuid>>::from_sql(kind, &bytes).unwrap(),
            [None, Some(key)]
        );
        field.nullable = false;
        assert_eq!(bindings.array(&field, &[&Value::Null]), Err(Error::Input));
    }

    #[test]
    fn request_limits_apply_only_to_supplied_values() {
        let field = counter();
        let rule = InputConstraint {
            field_id: field.id.clone(),
            source_span: SourceSpan {
                file: "request.ts".into(),
                start: 0,
                end: 7,
            },
            span: SourceSpan {
                file: "request.ts".into(),
                start: 13,
                end: 43,
            },
            min: Some(-4),
            max: Some(8),
            max_length: None,
            nullable: Some(false),
        };
        input::validate_constraint(&field, Some(&rule)).unwrap();
        for raw in ["-4", "0", "8", "-5", "9", "null"] {
            let value = serde_json::from_str(raw).unwrap();
            let original = input::value(&field, value).unwrap();
            let actual = input::request_value(&field, value, Some(&rule));
            if matches!(raw, "-4" | "0" | "8") {
                assert_eq!(actual, Ok(original));
            } else {
                assert_eq!(actual, Err(Error::Input));
            }
        }
        for (min, max) in [(-9, 0), (0, 13), (1, 0)] {
            let mut invalid = rule.clone();
            invalid.min = Some(min);
            invalid.max = Some(max);
            assert_eq!(
                input::validate_constraint(&field, Some(&invalid)),
                Err(Error::Plan)
            );
        }
        let mut other = field.clone();
        other.id = "other".into();
        assert_eq!(
            input::validate_constraint(&other, Some(&rule)),
            Err(Error::Plan)
        );
    }

    #[test]
    fn creation_defaults_match_the_field_type_and_range() {
        let mut field = counter();
        validate_values(&field).unwrap();
        assert_eq!(
            definition(&field).unwrap(),
            r#""counter" bigint CHECK ("counter" BETWEEN -8 AND 12) DEFAULT 0"#
        );
        for n in [-9, 13] {
            field.default = Some(FieldDefault::Integer(n));
            assert_eq!(validate_values(&field), Err(Error::Plan));
        }
        field.default = Some(FieldDefault::Boolean(false));
        assert_eq!(validate_values(&field), Err(Error::Plan));
        field.kind = FieldKind::Boolean;
        assert_eq!(validate_values(&field), Err(Error::Plan));
        field.min = None;
        field.max = None;
        validate_values(&field).unwrap();
        assert!(definition(&field).unwrap().ends_with(" DEFAULT false"));
        field.default = Some(FieldDefault::Null);
        validate_values(&field).unwrap();
        assert!(definition(&field).unwrap().ends_with(" DEFAULT NULL"));
        field.nullable = false;
        assert_eq!(validate_values(&field), Err(Error::Plan));
        field.default = None;
        validate_values(&field).unwrap();
        assert!(!definition(&field).unwrap().contains("DEFAULT"));
    }

    #[test]
    fn text_defaults_keep_literal_content_separate_from_null() {
        let mut field = Field {
            kind: FieldKind::Text,
            max_length: Some(4),
            min: None,
            max: None,
            default: Some(FieldDefault::Null),
            ..counter()
        };
        validate_values(&field).unwrap();
        assert!(definition(&field).unwrap().ends_with(" DEFAULT NULL"));
        field.nullable = false;
        for (value, literal) in [
            ("", "''"),
            ("null", "'null'"),
            (" 𠮷e\u{301}", "' 𠮷e\u{301}'"),
            ("a'b", "'a''b'"),
            (r"a'\b", r" E'a''\\b'"),
        ] {
            field.default = Some(FieldDefault::Text(value.into()));
            validate_values(&field).unwrap();
            assert_eq!(
                definition(&field).unwrap(),
                format!(
                    r#""counter" text CHECK (char_length("counter") <= 4) DEFAULT {literal} NOT NULL"#
                )
            );
        }
        for value in ["\0", " 𠮷e\u{301} "] {
            field.default = Some(FieldDefault::Text(value.into()));
            assert_eq!(validate_values(&field), Err(Error::Plan));
        }
        field.default = Some(FieldDefault::Text(String::new()));
        for length in [None, Some(0), Some(4097)] {
            field.max_length = length;
            assert_eq!(validate_values(&field), Err(Error::Plan));
        }
        field.max_length = Some(1);
        field.sensitive = Some(nowui_ir::Sensitive {
            span: field.span.clone(),
        });
        assert_eq!(validate_values(&field), Err(Error::Plan));
        field.sensitive = None;
        field.kind = FieldKind::Boolean;
        field.max_length = None;
        assert_eq!(validate_values(&field), Err(Error::Plan));
    }

    #[test]
    fn enum_literals_preserve_distinct_keys_and_quote_special_characters() {
        let keys = vec!["😀", "甲", "a", "A", "a'b", r"a\b"];
        assert_eq!(
            enum_literals(keys),
            r"'A', 'a', 'a''b',  E'a\\b', '甲', '😀'"
        );
    }
}
