//! 一次必命中的父键查询和一次完整的成员读取。两个条件都绑定原请求的唯一字段。
use crate::{Catalog, Result, bounded, error, field, grouped, input, input::Computed};
use nowui_ir::{
    CollectionLock, CollectionQuery, CollectionSave, FieldKind, Model, OrderBy, Projection,
    SaveInput,
};

fn projection(model: &Model, output: &input::Parameter) -> Result<Projection> {
    let source = output
        .source
        .as_ref()
        .ok_or_else(|| error(&output.span, "须直接投影原模型字段"))?;
    Ok(Projection {
        masked: None,
        name: output.name.clone(),
        field: grouped::column(model, source)?,
        span: output.span.clone(),
    })
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::CollectionQuery,
) -> Result<CollectionQuery> {
    let parent = catalog.model(&q.parent_model, &q.one)?;
    let child = catalog.model(&q.child_model, &op.execute)?;
    let request = catalog.contract(op.request()?, "Request", &op.span)?;
    let input = request.parameter(&q.parent.input, &q.parent.input_span)?;
    if request.fields.len() != 1 || input.optional || input.constraint.is_some() {
        return Err(error(&request.span, "整组读取只接受一个必填的原父主键"));
    }
    let primary = field(parent, &q.parent.field, &q.parent.field_span)?;
    if primary.kind != FieldKind::PrimaryKey {
        return Err(error(
            &q.parent.field_span,
            "整组读取须按父模型主键等值命中",
        ));
    }
    let source = input
        .source
        .as_ref()
        .ok_or_else(|| error(&input.span, "请直接复用父主键声明输入"))?;
    input.check_source(primary, &parent.name, false, &source.span)?;
    if q.filter.input != q.parent.input {
        return Err(error(&q.filter.input_span, "成员条件须使用同一个父键输入"));
    }

    let response = grouped::response(catalog, &q.response, &q.result_span)?;
    let scope = response.parameter(&q.scope, &q.scope_span)?;
    let items = response.parameter(&q.items, &q.result_span)?;
    let parent_object = matches!(&scope.computed,
        Some(Computed::Object { row, nullable: false }) if row == &q.scope_row);
    if response.fields.len() != 2 || !parent_object {
        return Err(error(
            &scope.span,
            "整组结果仅包含本次读取的非空父对象和成员数组",
        ));
    }
    let max_items = bounded::list_capacity(items, &q.member_row, 1)?;
    let scope_row = grouped::response(catalog, &q.scope_row, &q.one)?;
    let (key, version) = scope_fields(scope_row, parent, child)?;
    let row = grouped::response(catalog, &q.member_row, &op.execute)?;
    let [item] = row.fields.as_slice() else {
        return Err(error(&row.span, "每个成员只允许投影一个原外键"));
    };
    let member = projection(child, item)?;
    let foreign = field(child, &q.filter.field, &q.filter.field_span)?;
    let target = field(child, &member.field.field, &member.field.span)?;
    let group = child
        .collection_group(&foreign.id, &target.id)
        .ok_or_else(|| {
            error(
                &q.filter.field_span,
                "范围列与成员列须依次构成完整无条件唯一组",
            )
        })?;
    Ok(CollectionQuery {
        scope: q.scope.clone(),
        scope_span: q.scope_span.clone(),
        key,
        version,
        parent: q.parent.bind(primary, &source.span),
        one: q.one.clone(),
        on_missing: q.on_missing.bind(scope),
        items: q.items.clone(),
        items_span: items.span.clone(),
        items_binding_span: q.items_binding_span.clone(),
        result_span: q.result_span.clone(),
        member,
        filter: q.filter.bind(foreign, &source.span),
        order_by: OrderBy {
            field: grouped::column(child, &q.order_by.field)?,
            direction: q.order_by.direction,
            span: q.order_by.span.clone(),
        },
        group_span: group.span.clone(),
        max_items,
    })
}

fn scope_fields(
    row: &input::Contract,
    parent: &Model,
    child: &Model,
) -> Result<(Projection, Projection)> {
    let [key, version] = row.fields.as_slice() else {
        return Err(error(&row.span, "父对象须依次投影父主键和集合版本"));
    };
    let Some(Computed::CollectionVersion { column }) = &version.computed else {
        return Err(error(
            &version.span,
            "集合版本须用 Field.collectionVersion 引用范围外键，不能用父行版本代替",
        ));
    };
    let version = Projection {
        masked: None,
        name: version.name.clone(),
        field: grouped::column(child, column)?,
        span: version.span.clone(),
    };
    Ok((projection(parent, key)?, version))
}

fn save_input(parameter: &input::Parameter) -> SaveInput {
    SaveInput {
        name: parameter.name.clone(),
        span: parameter.span.clone(),
    }
}

pub fn save(
    catalog: &Catalog,
    op: &input::Operation,
    q: &input::CollectionSave,
) -> Result<CollectionSave> {
    let parent = catalog.model(&q.parent_model, &q.one)?;
    let child = catalog.model(&q.child_model, &q.list)?;
    let request = catalog.contract(op.request()?, "Request", &op.span)?;
    let input = request.parameter(&q.parent.input, &q.parent.input_span)?;
    let primary = field(parent, &q.parent.field, &q.parent.field_span)?;
    let source = input
        .source
        .as_ref()
        .ok_or_else(|| error(&input.span, "请直接复用父主键"))?;
    input.check_source(primary, &parent.name, false, &source.span)?;
    let version_input = request.parameter(&q.version_input, &q.invalid.test_span)?;
    let clear = request.parameter(&q.clear, &q.invalid.test_span)?;
    let items = request.parameter(&q.items, &q.wanted)?;
    if request.fields.len() != 4
        || request
            .fields
            .iter()
            .any(|p| p.optional || p.constraint.is_some())
        || !matches!(version_input.computed, Some(Computed::Int64))
        || !matches!(clear.computed, Some(Computed::Boolean))
    {
        return Err(error(
            &request.span,
            "整组保存仅接受必填的父主键、Int64 集合版本、目标数组和布尔清空标记",
        ));
    }
    let array = items
        .array
        .as_ref()
        .ok_or_else(|| error(&items.span, "目标项须声明有界数组"))?;
    let max_items = bounded::list_capacity(items, &array.row, 1)?;
    let targets = catalog.contract(&array.row, "Request", &items.span)?;
    let [target] = targets.fields.as_slice() else {
        return Err(error(&targets.span, "目标项只接受一个原成员外键"));
    };
    if target.name != q.target || target.optional || target.constraint.is_some() {
        return Err(error(&q.wanted, "请直接使用目标项的必填成员键"));
    }
    let target = projection(child, target)?;
    let scope = grouped::response(catalog, &q.scope_row, &q.one)?;
    let (key, version) = scope_fields(scope, parent, child)?;
    if version.name != q.version_name {
        return Err(error(&q.stale.test_span, "须比较同一范围的集合版本"));
    }
    let current = grouped::response(catalog, &q.current_row, &q.list)?;
    let [row_key, row_version, member] = current.fields.as_slice() else {
        return Err(error(&current.span, "原组须依次投影主键、旧版本和成员键"));
    };
    if member.name != q.member {
        return Err(error(&q.existing, "须用原组成员键建立集合"));
    }
    let member = projection(child, member)?;
    let foreign = field(child, &q.filter.field, &q.filter.field_span)?;
    let column = field(child, &member.field.field, &member.field.span)?;
    let group = child
        .collection_group(&foreign.id, &column.id)
        .ok_or_else(|| error(&q.filter.field_span, "范围与成员须完整匹配无条件唯一组"))?;
    let call = &q.lock;
    let lock = catalog
        .locks
        .get(call.id.as_str())
        .ok_or_else(|| error(&call.call_span, "找不到本模块参数锁"))?;
    if lock.key_name != call.key_name || call.input != q.parent.input {
        return Err(error(&call.input_span, "锁键须直接来自本次读取的父键输入"));
    }
    Ok(CollectionSave {
        version_input: save_input(version_input),
        items: save_input(items),
        clear: save_input(clear),
        target,
        max_items,
        lock: CollectionLock {
            id: lock.id.clone(),
            name: lock.name.clone(),
            slot: call.slot.clone(),
            mode: call.mode,
            key_name: lock.key_name.clone(),
            key: lock.key.clone(),
            declaration_span: lock.declaration_span.clone(),
            call_span: call.call_span.clone(),
            input_span: call.input_span.clone(),
            locked_span: call.locked_span.clone(),
        },
        wanted: q.wanted.clone(),
        invalid: q.invalid.clone(),
        key,
        version,
        parent: q.parent.bind(primary, &source.span),
        one: q.one.clone(),
        stale: q.stale.clone(),
        current_key: projection(child, row_key)?,
        current_version: projection(child, row_version)?,
        member,
        filter: q.filter.bind(foreign, &source.span),
        order_by: OrderBy {
            field: grouped::column(child, &q.order_by.field)?,
            direction: q.order_by.direction,
            span: q.order_by.span.clone(),
        },
        group_span: group.span.clone(),
        list: q.list.clone(),
        existing: q.existing.clone(),
        remove: q.remove.clone(),
        add: q.add.clone(),
        unchanged: q.unchanged.clone(),
        delete: q.delete.clone(),
        insert: q.insert.clone(),
    })
}
