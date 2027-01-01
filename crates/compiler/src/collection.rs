//! 一次必命中的父键查询和一次完整的成员读取。两个条件都绑定原请求的唯一字段。
use crate::{Catalog, Result, bounded, error, field, grouped, input, input::Computed};
use nowui_ir::{CollectionQuery, FieldKind, Model, OrderBy, Projection};

fn projection(model: &Model, output: &input::Parameter) -> Result<Projection> {
    let source = output
        .source
        .as_ref()
        .ok_or_else(|| error(&output.span, "须直接投影原模型字段"))?;
    Ok(Projection {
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
    let row = grouped::response(catalog, &q.scope_row, &q.one)?;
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
        name: version.name.clone(),
        field: grouped::column(child, column)?,
        span: version.span.clone(),
    };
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
        key: projection(parent, key)?,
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
