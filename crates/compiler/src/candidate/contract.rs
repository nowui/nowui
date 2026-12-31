//! 只序列化客户端核对请求和结果所需的公开事实。源码和存储映射留在原计划。
use super::Selection;
use nowui_ir::{
    ApiPlan, Assignment, BoundedQuery, FieldKind, MAX_SAFE_INTEGER, Model, Operation, ReadBound,
};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Query<'a> {
    pub(crate) operation_id: &'a str,
    name: &'a str,
    kind: &'static str,
    input: Input<'a>,
    output: Output<'a>,
    errors: &'static [&'static str],
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Input<'a> {
    None,
    Uuid {
        name: &'a str,
    },
    UuidArray {
        name: &'a str,
        min_items: u32,
        max_items: u32,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output<'a> {
    kind: &'static str,
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_items: Option<u32>,
    fields: Vec<Field<'a>>,
}

#[derive(Serialize)]
struct Field<'a> {
    name: &'a str,
    #[serde(flatten)]
    value: Value,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Value {
    Uuid { nullable: bool },
    Text { nullable: bool, max_length: u32 },
    Integer { nullable: bool, min: i64 },
    Version { nullable: bool },
}

pub(super) fn public_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        && !matches!(name, "constructor" | "prototype")
}

fn key_name<'a>(model: &Model, key: &'a Assignment) -> Result<&'a str, String> {
    if !public_name(&key.input)
        || !model
            .fields
            .iter()
            .any(|f| f.name == key.field && f.kind == FieldKind::PrimaryKey && !f.nullable)
    {
        return Err("输入必须直接来自查询模型的必填主键，且具备安全的公开名称".into());
    }
    Ok(&key.input)
}

fn fields<'a>(
    model: &Model,
    query: &'a BoundedQuery,
    scope: &Selection,
) -> Result<Vec<Field<'a>>, String> {
    let mut paths: HashSet<_> = scope.output.iter().map(String::as_str).collect();
    if paths.is_empty() || paths.len() != scope.output.len() || !public_name(&query.result) {
        return Err("请核对公开结果名和获准输出，不能缺失或重复".into());
    }
    let mut fields = Vec::new();
    for projection in &query.projection {
        let name = &projection.name;
        let path = format!("{}.{name}", query.result);
        if !public_name(name) || !paths.remove(path.as_str()) {
            return Err("输出别名不安全、重复或不在本版批准范围".into());
        }
        let source = &projection.field;
        if source.model != model.name || source.via.is_some() {
            return Err("当前仅能交付同一模型的直接投影".into());
        }
        let field = model
            .fields
            .iter()
            .find(|f| f.name == source.field)
            .ok_or("找不到输出字段来源")?;
        let nullable = field.nullable;
        let value = match field.kind {
            FieldKind::PrimaryKey => Value::Uuid { nullable },
            FieldKind::Text => Value::Text {
                nullable,
                max_length: field.max_length.ok_or("文本缺少长度上限")?,
            },
            FieldKind::Integer => Value::Integer {
                nullable,
                min: field.min.unwrap_or(-MAX_SAFE_INTEGER),
            },
            FieldKind::Version => Value::Version { nullable },
            _ => return Err("尚不支持此输出字段类型".into()),
        };
        fields.push(Field { name, value });
    }
    if !paths.is_empty() {
        return Err("批准范围含合同未声明的输出路径".into());
    }
    Ok(fields)
}

pub(super) fn query<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    query: &'a BoundedQuery,
    scope: &Selection,
) -> Result<Query<'a>, String> {
    let provider = op
        .service_calls
        .last()
        .map_or(&op.module_id, |call| &call.module_id);
    let model = plan
        .models
        .iter()
        .find(|m| &m.module_id == provider && m.name == query.model)
        .ok_or("查询模型来源与实际提供方不符")?;
    let (input, max_items) = match &query.bound {
        ReadBound::One { key } => (
            Input::Uuid {
                name: key_name(model, key)?,
            },
            None,
        ),
        ReadBound::KeySet {
            key,
            min_items,
            max_items,
        } => (
            Input::UuidArray {
                name: key_name(model, key)?,
                min_items: *min_items,
                max_items: *max_items,
            },
            Some(*max_items),
        ),
        ReadBound::Limit { limit, .. } => (Input::None, Some(*limit)),
    };
    let matches = match (&input, scope.input.as_slice()) {
        (Input::None, []) => true,
        (Input::Uuid { name } | Input::UuidArray { name, .. }, [path]) => name == path,
        _ => false,
    };
    if !matches {
        return Err("批准的输入路径与请求合同不符".into());
    }
    // 公开有效上限，不把响应容器容量误当作查询允许返回的条数。
    match (max_items, query.result_max_items) {
        (None, None) => {}
        (Some(rows), Some(capacity)) if (1..=100).contains(&rows) && rows <= capacity => {}
        _ => return Err("查询上限与响应合同不一致".into()),
    }
    Ok(Query {
        operation_id: &op.id,
        name: &op.name,
        kind: "query",
        input,
        output: Output {
            kind: if max_items.is_some() {
                "list"
            } else {
                "nullableObject"
            },
            name: &query.result,
            max_items,
            fields: fields(model, query, scope)?,
        },
        errors: &[
            "INVALID_INPUT",
            "LIMIT",
            "FORBIDDEN",
            "BUILD_MISMATCH",
            "DATABASE_UNVERIFIED",
            "OVERLOADED",
            "EXECUTION_FAILED",
        ],
    })
}
