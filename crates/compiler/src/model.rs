use std::collections::HashSet;

use nowui_ir::{Field, FieldKind, MAX_SAFE_INTEGER, Model, SourceSpan};

use crate::{Result, error, input};

/// 标识符只来自具名声明，物理名最长 63 字节，避免 PostgreSQL 截断后撞名。
fn physical_name(name: &str, span: &SourceSpan) -> Result<String> {
    let mut result = String::new();
    let mut previous_lower = false;
    let mut chars = name.chars().peekable();
    while let Some(c) = chars.next() {
        if !c.is_ascii_alphanumeric() {
            return Err(error(span, "模型与持久化字段须使用英文驼峰名称"));
        }
        if c.is_ascii_uppercase()
            && !result.is_empty()
            && (previous_lower || chars.peek().is_some_and(char::is_ascii_lowercase))
        {
            result.push('_');
        }
        result.push(c.to_ascii_lowercase());
        previous_lower = !c.is_ascii_uppercase();
    }
    if result.is_empty() || result.len() > 63 {
        return Err(error(span, "表名或列名须在 1 至 63 字节内"));
    }
    Ok(result)
}

pub(crate) fn uuid_v4(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes[14] == b'4'
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

pub fn register(ids: &mut HashSet<String>, id: &str, span: &SourceSpan) -> Result<String> {
    let id = id.to_ascii_lowercase();
    if !uuid_v4(&id) {
        return Err(error(span, "@nowuiId 必须是 UUIDv4")
            .suggest("核对原声明的身份。新增独立声明时分配未使用的 UUIDv4。"));
    }
    if !ids.insert(id.clone()) {
        return Err(error(span, format!("@nowuiId {id} 已用于其他声明"))
            .suggest("查找重复身份。移动声明时只保留一处，复制新声明时分配新的 UUIDv4。"));
    }
    Ok(id)
}

pub fn models(module: &input::Module, ids: &mut HashSet<String>) -> Result<Vec<Model>> {
    let input = &module.models;
    let names: HashSet<_> = input.iter().map(|model| &model.name).collect();
    let mut tables = HashSet::new();
    let mut result = Vec::new();
    for model in input {
        if model.fields.len() >= 64 {
            return Err(error(&model.span, "模型包含系统版本在内最多支持 64 列"));
        }
        let id = register(ids, &model.id, &model.span)?;
        let table = physical_name(&model.name, &model.span)?;
        if !tables.insert(table.clone()) {
            return Err(error(&model.span, "多个模型映射到同一张表"));
        }
        let mut columns = HashSet::from(["version".to_owned()]);
        let mut fields = Vec::new();
        let mut primary_keys = 0;
        for field in &model.fields {
            let column = physical_name(&field.name, &field.span)?;
            if field.max_length.is_some_and(|max| max > 4096) {
                return Err(error(
                    &field.span,
                    "当前执行目标最多支持 4096 字符的文本字段",
                ));
            }
            if !columns.insert(column.clone()) {
                return Err(error(&field.span, "列名冲突或覆盖系统字段 version"));
            }
            match field.kind {
                FieldKind::PrimaryKey => {
                    primary_keys += 1;
                    if !column.ends_with("_id") {
                        return Err(error(&field.span, "主键须使用以 Id 结尾的具名字段"));
                    }
                }
                FieldKind::Reference
                    if !field
                        .references
                        .as_ref()
                        .is_some_and(|name| names.contains(name)) =>
                {
                    return Err(error(&field.span, "外键须指向已声明的模型"));
                }
                FieldKind::Integer
                    if field.min.is_some_and(|min| {
                        !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&min)
                    }) =>
                {
                    return Err(error(&field.span, "整数下限超出安全范围"));
                }
                FieldKind::Version => return Err(error(&field.span, "version 由系统提供")),
                _ => {}
            }
            fields.push(Field {
                id: register(ids, &field.id, &field.span)?,
                name: field.name.clone(),
                column,
                kind: field.kind,
                references: field.references.clone(),
                nullable: field.nullable,
                max_length: field.max_length,
                min: field.min,
                default: field.default,
                span: field.span.clone(),
            });
        }
        if primary_keys != 1 {
            return Err(error(&model.span, "每个模型必须声明一个主键"));
        }
        // 系统字段的身份只从所属模型的永久身份和固定职责派生。
        fields.push(Field {
            id: format!("{id}/version"),
            name: "version".into(),
            column: "version".into(),
            kind: FieldKind::Version,
            references: None,
            nullable: false,
            max_length: None,
            min: None,
            default: None,
            span: model.span.clone(),
        });
        result.push(Model {
            module_id: module.module_id.clone(),
            id,
            name: model.name.clone(),
            table,
            fields,
            unique: Vec::new(),
            indexes: Vec::new(),
            span: model.span.clone(),
        });
    }
    Ok(result)
}
