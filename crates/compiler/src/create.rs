//! 将真实的父项插入、原项展开和子项插入编译为一个事务计划。
use crate::{
    Catalog, Result,
    command::{Batch, MAX_BATCH_ITEMS, batch, valid_batch},
    error, field, input,
};
use nowui_ir::{Create, Field, FieldKind, FieldRef, Insert, InsertValue, KeyPrefix, Model};
use std::collections::HashSet;

fn key(model: &Model) -> &Field {
    model
        .fields
        .iter()
        .find(|f| f.kind == FieldKind::PrimaryKey)
        .expect("模型校验已确认唯一主键")
}

fn insert(
    source: &input::Insert,
    model: &Model,
    batch: &Batch<'_>,
    nested: Option<&input::Parameter>,
) -> Result<Insert> {
    let mut used = HashSet::new();
    if let Some(input) = nested {
        used.insert(&input.name);
    }
    let mut values = Vec::new();
    for value in &source.values {
        let target = field(model, &value.field, &value.span)?;
        let parameter = batch.row.parameter(&value.input, &value.input_span)?;
        let input_constraint =
            parameter.check_source(target, &model.name, parameter.optional, &value.input_span)?;
        used.insert(&parameter.name);
        values.push(InsertValue {
            field: target.name.clone(),
            input: parameter.name.clone(),
            optional: parameter.optional,
            input_span: value.input_span.clone(),
            input_constraint,
            span: value.span.clone(),
        });
    }
    batch.row.check_used(&used)?;
    Ok(Insert {
        model: model.name.clone(),
        items: source.items.clone(),
        min_items: batch.min,
        max_items: batch.max,
        key: key(model).name.clone(),
        values,
        span: source.span.clone(),
        execute: source.execute.clone(),
    })
}

fn check_insert(
    source: &Insert,
    model: &Model,
    generated: &Field,
    nested: Option<&String>,
) -> Result<()> {
    if source.items.is_empty() || source.key != key(model).name || source.values.len() > 32 {
        return Err(error(
            &source.span,
            "创建须使用具名数组和本表主键，输入赋值最多 32 列",
        ));
    }
    let mut used: HashSet<_> = nested.into_iter().collect();
    let mut assigned = HashSet::from([&generated.id]);
    for value in &source.values {
        let target = field(model, &value.field, &value.span)?;
        if matches!(target.kind, FieldKind::Decimal | FieldKind::Currency) {
            return Err(error(&value.input_span, "创建暂不支持写入小数或币种字段"));
        }
        if target.kind.is_system()
            || matches!(target.kind, FieldKind::PrimaryKey | FieldKind::Reference)
        {
            return Err(error(
                &value.span,
                "主键、版本和系统时间由系统生成，子项外键只接收所属父键",
            ));
        }
        if value.optional && target.default.is_none() {
            return Err(error(
                &value.input_span,
                "可省略的创建字段必须具备创建默认值",
            ));
        }
        if value.input.is_empty() || !used.insert(&value.input) || !assigned.insert(&target.id) {
            return Err(error(&value.span, "每项输入须与实际写入列一一对应"));
        }
    }
    for target in &model.fields {
        if target.kind != FieldKind::PrimaryKey
            && !target.kind.is_system()
            && !assigned.contains(&target.id)
            && target.default.is_none()
        {
            return Err(error(
                &source.execute,
                format!("创建缺少必填列 {}", target.name),
            ));
        }
    }
    Ok(())
}

fn child_foreign_key<'a>(child: &'a Model, parent: &Model, link: &FieldRef) -> Result<&'a Field> {
    let foreign = field(child, &link.field, &link.span)?;
    if link.model != child.name
        || link.via.is_some()
        || foreign.kind != FieldKind::Reference
        || foreign.nullable
        || foreign.references.as_ref() != Some(&parent.name)
    {
        return Err(error(&link.span, "子项须用非空外键直接指向当前父模型"));
    }
    Ok(foreign)
}

pub fn compile(catalog: &Catalog, op: &input::Operation, create: &input::Create) -> Result<Create> {
    let parent = catalog.model(&create.parent.model, &create.parent.span)?;
    let child = catalog.model(&create.child.model, &create.child.span)?;
    let parents = batch(catalog, op, &create.parent.items, &create.parent.span)?;
    let nested = parents
        .row
        .parameter(&create.child.items, &create.child.span)?;
    let array = nested
        .array
        .as_ref()
        .ok_or_else(|| error(&nested.span, "子项须来自原父项的数组字段"))?;
    let children = Batch {
        row: catalog.contract(&array.row, "Request", &nested.span)?,
        min: array.min_items,
        max: array.max_items.unwrap_or(MAX_BATCH_ITEMS),
    };
    let path = &create.path;
    if path.key != key(parent).name {
        return Err(error(&path.key_span, "文本拼接必须使用本次生成的父项主键"));
    }
    let insert_parent = insert(&create.parent, parent, &parents, Some(nested))?;
    let result = crate::command_result::created(catalog, parent, &insert_parent, &create.result)?;
    let plan = Create {
        parent: insert_parent,
        child: insert(&create.child, child, &children, None)?,
        max_total_items: MAX_BATCH_ITEMS,
        path: KeyPrefix {
            field: path.field.clone(),
            prefix: path.prefix.clone(),
            key_span: path.key_span.clone(),
            span: path.span.clone(),
        },
        foreign_key: create.foreign_key.clone(),
        result,
        recovery: create.recovery,
        recovery_span: create.recovery_span.clone(),
        sites: create.sites.clone(),
    };
    check(&plan, parent, child)?;
    Ok(plan)
}

/// 源码编译与计划重读共用，先验证两层范围再计算合计，避免异常大值溢出。
pub fn check(create: &Create, parent: &Model, child: &Model) -> Result<()> {
    let parents = &create.parent;
    let children = &create.child;
    if !valid_batch(parents.min_items, parents.max_items) {
        return Err(error(&parents.span, "父项数组范围须在 1 至 100 内"));
    }
    if children.min_items > children.max_items
        || children.max_items > MAX_BATCH_ITEMS
        || create.max_total_items > MAX_BATCH_ITEMS
        || parents.min_items * (children.min_items + 1) > create.max_total_items
    {
        return Err(error(
            &children.span,
            "各数组范围须有效且父子项合计不能超过 100 项",
        ));
    }
    let path = &create.path;
    let target = field(parent, &path.field, &path.span)?;
    // 规范 UUID 字符串含连字符，共 36 个字符。
    if target.kind != FieldKind::Text
        || path.prefix.contains('\0')
        || target
            .max_length
            .is_none_or(|limit| path.prefix.chars().count() + 36 > limit as usize)
    {
        return Err(error(
            &path.span,
            "目标文本列必须容纳有效前缀和完整的 UUID 主键",
        ));
    }
    let link = &create.foreign_key;
    let foreign = child_foreign_key(child, parent, link)?;
    check_insert(parents, parent, target, Some(&children.items))?;
    check_insert(children, child, foreign, None)
}
