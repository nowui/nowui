use std::collections::{HashMap, HashSet};

use nowui_ir::{
    ApiPlan, Field, FieldDefault, FieldKind, KeyPredicate, MAX_SAFE_INTEGER, Model, SourceSpan,
};

use crate::{Result, error, input};

// 固定职责同时决定字段身份、物理保留名和计划中三列的顺序。
const SYSTEM_FIELDS: [(&str, &str, FieldKind); 3] = [
    ("version", "version", FieldKind::Version),
    ("createdAt", "created_at", FieldKind::CreatedAt),
    ("updatedAt", "updated_at", FieldKind::UpdatedAt),
];

pub(crate) fn is_system_field_id(model_id: &str, field_id: &str) -> bool {
    field_id.split_once('/').is_some_and(|(owner, role)| {
        owner == model_id && SYSTEM_FIELDS.iter().any(|(name, _, _)| *name == role)
    })
}

// 读入计划时已逐列核对身份和约束。旧表可能只有版本列，只有交付候选时要求完整布局。
pub fn has_current_system_fields(model: &Model) -> bool {
    let Some((ordinary, system)) = model.fields.split_last_chunk::<{ SYSTEM_FIELDS.len() }>()
    else {
        return false;
    };
    !ordinary.iter().any(|f| f.kind.is_system())
        && system
            .iter()
            .zip(SYSTEM_FIELDS)
            .all(|(field, (_, _, kind))| field.kind == kind && field.span == model.span)
}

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

pub fn register(ids: &mut HashSet<String>, id: &str, span: &SourceSpan) -> Result<String> {
    // 源码身份已由前端统一为小写。计划引用必须与登记值逐字一致。
    if id.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(error(span, "计划中的永久身份须为小写 UUIDv4"));
    }
    if !nowui_ir::uuid_v4(id) {
        return Err(error(span, "@nowuiId 必须是 UUIDv4")
            .suggest("核对原声明的身份。新增独立声明时分配未使用的 UUIDv4。"));
    }
    if !ids.insert(id.to_owned()) {
        return Err(error(span, format!("@nowuiId {id} 已用于其他声明"))
            .suggest("查找重复身份。移动声明时只保留一处，复制新声明时分配新的 UUIDv4。"));
    }
    Ok(id.to_owned())
}

pub(crate) fn integer_bounds(field: &Field) -> Result<(i64, i64)> {
    let min = field.min.unwrap_or(-MAX_SAFE_INTEGER);
    let max = field.max.unwrap_or(MAX_SAFE_INTEGER);
    if min < -MAX_SAFE_INTEGER || max > MAX_SAFE_INTEGER || min > max {
        return Err(error(
            &field.span,
            "整数上下限须在安全范围内，且下限不能大于上限",
        ));
    }
    Ok((min, max))
}

/// 原计划按声明顺序定位字面量。公开值域和结构比较都按 UTF-8 字节序排列，保留原文。
pub fn enum_keys(field: &Field) -> Vec<&str> {
    let mut keys: Vec<_> = field
        .enum_values
        .iter()
        .map(|value| value.key.as_str())
        .collect();
    keys.sort_unstable();
    keys
}

fn check_values(model: &Model, field: &Field) -> Result<()> {
    if field.kind == FieldKind::Integer {
        let (min, max) = integer_bounds(field)?;
        if let Some(FieldDefault::Integer(n)) = field.default
            && !(min..=max).contains(&n)
        {
            return Err(error(&field.span, "整数创建默认值超出字段范围"));
        }
    } else if field.min.is_some() || field.max.is_some() {
        return Err(error(&field.span, "只有普通整数可以声明整数上下限"));
    }
    match &field.default {
        None => {}
        Some(FieldDefault::Null) if field.nullable => {}
        Some(FieldDefault::Boolean(_)) if field.kind == FieldKind::Boolean => {}
        Some(FieldDefault::Integer(_)) if field.kind == FieldKind::Integer => {}
        Some(FieldDefault::Text(value))
            if field.kind == FieldKind::Text && field.sensitive.is_none() =>
        {
            if value.contains('\0')
                || field
                    .max_length
                    .is_none_or(|max| value.chars().count() > max as usize)
            {
                return Err(error(
                    &field.span,
                    "文本创建默认值含 U+0000 或超出字段长度上限",
                ));
            }
        }
        _ => return Err(error(&field.span, "创建默认值与字段类型或可空性不符")),
    }
    match (field.kind, field.max_length) {
        (FieldKind::Text, Some(1..=4096)) => {}
        (FieldKind::Text, _) => {
            return Err(error(
                &field.span,
                "文本字段须声明 1 至 4096 字符的长度上限",
            ));
        }
        (_, Some(_)) => return Err(error(&field.span, "只有文本字段可以声明长度上限")),
        (_, None) => {}
    }
    if field.references.is_some() && field.kind != FieldKind::Reference {
        return Err(error(&field.span, "只有外键可以指定关联模型"));
    }
    if field.kind == FieldKind::Reference && field.default.is_some() {
        return Err(error(&field.span, "外键不支持创建默认值"));
    }
    // 不能把系统列改标为普通瞬时来绕过身份核对。
    let system = SYSTEM_FIELDS.into_iter().find(|(name, column, kind)| {
        field.name == *name || field.column == *column || field.kind == *kind
    });
    if let Some((name, column, kind)) = system
        && (field.kind != kind
            || field.name != name
            || field.column != column
            || field.id != format!("{}/{name}", model.id)
            || field.nullable)
    {
        return Err(error(
            &field.span,
            "系统字段必须由所属模型派生，不能更改身份、列名或约束",
        ));
    }
    if field.kind == FieldKind::Decimal {
        let spec = field
            .decimal
            .as_ref()
            .ok_or_else(|| error(&field.span, "小数缺少精度声明"))?;
        if !(1..=1000).contains(&spec.precision) || spec.scale > spec.precision {
            return Err(error(
                &field.span,
                "小数总位数须在 1 至 1000 之间，小数位数不能超过总位数",
            ));
        }
        if let Some(currency) = &spec.currency
            && !model
                .fields
                .iter()
                .any(|f| f.id == currency.field_id && f.kind == FieldKind::Currency)
        {
            return Err(error(
                &currency.span,
                "金额须绑定本模型用 Field.currency() 声明的币种字段",
            ));
        }
    } else if field.decimal.is_some() {
        return Err(error(&field.span, "只有小数字段可以声明精度和币种来源"));
    }
    if field.kind == FieldKind::Currency && (field.nullable || field.default.is_some()) {
        return Err(error(&field.span, "币种字段必须非空且不得设置默认值"));
    }
    if field.kind == FieldKind::Enum {
        if field.enum_values.is_empty() {
            return Err(error(&field.span, "枚举必须声明至少一个键"));
        }
        let mut keys = HashSet::new();
        for value in &field.enum_values {
            if value.key.is_empty() || value.key.contains('\0') {
                return Err(error(&value.span, "枚举键不能为空或含有 U+0000"));
            }
            if !keys.insert(&value.key) {
                return Err(error(&value.span, "同一字段不能重复声明相同的枚举键"));
            }
        }
    } else if !field.enum_values.is_empty() {
        return Err(error(&field.span, "只有枚举字段可以声明枚举键"));
    }
    Ok(())
}

// 读取已保存计划时也要核实声明身份和外键闭包。摘要一致不能证明目标主键存在。
pub fn check_plan(plan: &ApiPlan) -> Result<HashSet<String>> {
    let mut ids = HashSet::new();
    let mut tables = HashSet::new();
    let models: HashSet<_> = plan
        .models
        .iter()
        .map(|m| (&m.module_id, &m.name))
        .collect();
    for model in &plan.models {
        register(&mut ids, &model.id, &model.span)?;
        if physical_name(&model.name, &model.span)? != model.table || !tables.insert(&model.table) {
            return Err(error(&model.span, "已选模型的物理表映射不一致或重复"));
        }
        let mut columns = HashSet::new();
        for field in &model.fields {
            if !field.kind.is_system() {
                register(&mut ids, &field.id, &field.span)?;
            }
            if physical_name(&field.name, &field.span)? != field.column {
                return Err(error(&field.span, "字段名与物理列映射不一致"));
            }
            if !columns.insert(&field.column) {
                return Err(error(&field.span, "同一模型的物理列名重复"));
            }
            if field.kind == FieldKind::Reference
                && !field
                    .references
                    .as_ref()
                    .is_some_and(|target| models.contains(&(&model.module_id, target)))
            {
                return Err(error(&field.span, "外键须指向同一模块内的实际模型主键"));
            }
        }
        check_model(model)?;
    }
    Ok(ids)
}

fn check_model(model: &Model) -> Result<()> {
    let mut keys = model
        .fields
        .iter()
        .filter(|f| f.kind == FieldKind::PrimaryKey);
    let Some(primary) = keys.next() else {
        return Err(error(&model.span, "每个模型必须声明一个主键"));
    };
    if keys.next().is_some() || primary.nullable {
        return Err(error(&model.span, "每个模型只能有一个非空主键"));
    }
    for field in &model.fields {
        check_values(model, field)?;
    }
    if model.unique.is_empty() && model.indexes.is_empty() {
        return Ok(());
    }
    let fields: HashMap<_, _> = model
        .fields
        .iter()
        .filter(|f| !f.kind.is_system())
        .map(|f| (&f.id, f))
        .collect();
    if let Some(group) = model.indexes.iter().find(|g| g.predicate.is_some()) {
        return Err(error(&group.span, "普通索引不支持条件声明"));
    }
    // 主键和无条件唯一组合已经提供相同键序的索引。
    let mut seen = HashSet::from([(vec![primary.id.as_str()], None)]);
    for group in model.unique.iter().chain(&model.indexes) {
        if group.fields.is_empty() {
            return Err(error(&group.span, "字段组合不能为空"));
        }
        if let Some(extra) = group.fields.get(32) {
            return Err(error(
                &extra.span,
                "当前 PostgreSQL 目标每组最多支持 32 个键字段",
            ));
        }
        let mut members = Vec::new();
        for member in &group.fields {
            let field = fields
                .get(&member.field_id)
                .ok_or_else(|| error(&member.span, "组合成员须属于本模型的持久字段"))?;
            if field.nullable {
                return Err(error(
                    &member.span,
                    "当前组合不支持可空字段，无法核实空值语义",
                ));
            }
            let id = member.field_id.as_str();
            if members.contains(&id) {
                return Err(error(&member.span, "同一组合不能重复使用字段"));
            }
            members.push(id);
        }
        let predicate = match &group.predicate {
            None => None,
            Some(KeyPredicate::IsNull {
                field_id,
                field_span,
                ..
            }) => {
                let field = fields
                    .get(field_id)
                    .ok_or_else(|| error(field_span, "条件唯一须使用本模型的持久字段"))?;
                if !field.nullable {
                    return Err(error(field_span, "条件唯一的空值判断必须引用可空字段"));
                }
                if field.kind == FieldKind::Reference {
                    return Err(error(field_span, "条件唯一暂不支持对可空外键判空"));
                }
                Some(field_id.as_str())
            }
        };
        if !seen.insert((members, predicate)) {
            return Err(error(
                &group.span,
                "相同条件下，主键、唯一组合和普通索引不能重复相同顺序的字段组合",
            )
            .suggest("保留主键和需要的唯一约束，删除同序重复声明。"));
        }
    }
    Ok(())
}

pub fn models(module: &input::Module, ids: &mut HashSet<String>) -> Result<Vec<Model>> {
    let input = &module.models;
    let names: HashSet<_> = input.iter().map(|model| &model.name).collect();
    let mut tables = HashSet::new();
    let mut result = Vec::new();
    for model in input {
        if let Some(extra) = model.fields.get(64 - SYSTEM_FIELDS.len()) {
            return Err(error(
                &extra.span,
                "模型含版本和两列系统时间最多 64 列，含主键最多声明 61 列",
            ));
        }
        let id = register(ids, &model.id, &model.span)?;
        let table = physical_name(&model.name, &model.span)?;
        if !tables.insert(table.clone()) {
            return Err(error(&model.span, "多个模型映射到同一张表"));
        }
        let mut columns = HashSet::from(SYSTEM_FIELDS.map(|(_, column, _)| column.to_owned()));
        let mut fields = Vec::with_capacity(model.fields.len() + SYSTEM_FIELDS.len());
        for field in &model.fields {
            let column = physical_name(&field.name, &field.span)?;
            if !columns.insert(column.clone()) {
                return Err(error(
                    &field.span,
                    format!("物理列 {column} 重复或与系统列冲突"),
                ));
            }
            match field.kind {
                FieldKind::PrimaryKey if !column.ends_with("_id") => {
                    return Err(error(&field.span, "主键须使用以 Id 结尾的具名字段"));
                }
                FieldKind::Reference
                    if !field
                        .references
                        .as_ref()
                        .is_some_and(|name| names.contains(name)) =>
                {
                    return Err(error(&field.span, "外键须指向已声明的模型"));
                }
                kind if kind.is_system() => {
                    return Err(error(&field.span, "系统字段只能由模型自动提供"));
                }
                _ => {}
            }
            fields.push(Field {
                id: register(ids, &field.id, &field.span)?,
                name: field.name.clone(),
                column,
                kind: field.kind,
                sensitive: field.sensitive.clone(),
                enum_values: field.enum_values.clone(),
                decimal: field.decimal.clone(),
                references: field.references.clone(),
                nullable: field.nullable,
                max_length: field.max_length,
                min: field.min,
                max: field.max,
                default: field.default.clone(),
                span: field.span.clone(),
            });
        }
        fields.extend(SYSTEM_FIELDS.map(|(name, column, kind)| Field {
            id: format!("{id}/{name}"),
            name: name.into(),
            column: column.into(),
            kind,
            sensitive: None,
            enum_values: Vec::new(),
            decimal: None,
            references: None,
            nullable: false,
            max_length: None,
            min: None,
            max: None,
            default: None,
            span: model.span.clone(),
        }));
        let compiled = Model {
            module_id: module.module_id.clone(),
            id,
            name: model.name.clone(),
            table,
            fields,
            unique: model.unique.clone(),
            indexes: model.indexes.clone(),
            span: model.span.clone(),
        };
        check_model(&compiled)?;
        result.push(compiled);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn text_defaults_preserve_original_code_points_and_nullability() {
        let span = json!({"file": "source.ts", "start": 0, "end": 1});
        let model: Model = serde_json::from_value(json!({
            "moduleId": "m", "id": "t", "name": "T", "table": "t", "span": span,
            "fields": [{
                "id": "f", "name": "value", "column": "value", "span": span,
                "kind": "text", "nullable": true, "maxLength": 2
            }]
        }))
        .unwrap();
        let mut field = model.fields[0].clone();
        for raw in [
            json!(null),
            json!("null"),
            json!({"text": ""}),
            json!({"text": " 𠮷"}),
        ] {
            field.default = serde_json::from_value(raw.clone()).unwrap();
            assert!(check_values(&model, &field).is_ok());
            assert_eq!(json!(field.default), raw);
        }
        field.nullable = false;
        assert!(check_values(&model, &field).is_ok());
        for value in ["a\0", "e\u{301}X"] {
            field.default = Some(FieldDefault::Text(value.into()));
            assert!(check_values(&model, &field).is_err());
        }
        field.default = Some(FieldDefault::Null);
        assert!(check_values(&model, &field).is_err());
    }
}
