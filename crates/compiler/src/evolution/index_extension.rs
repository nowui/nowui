//! 只确认声明中的一次普通索引追加。目录覆盖、实际成本和执行授权由执行端核实。
use super::check_migration_assembly;
use crate::model::has_current_system_fields;
use nowui_ir::{ApiPlan, Field, FieldKind, Model};

#[derive(Debug)]
pub struct IndexExtension<'a> {
    pub model: &'a Model,
    pub field: &'a Field,
}

/// 两份计划先经 read_plan 核验。表和列都取目标版原声明，不从索引名称推断。
pub fn check_index_extension<'a>(
    previous: &ApiPlan,
    next: &'a ApiPlan,
    application_id: &str,
    module_id: &str,
    model_id: &str,
    field_id: &str,
) -> Result<IndexExtension<'a>, String> {
    check_migration_assembly(previous, next)?;
    if previous.assembly.application.id != application_id || previous.operations != next.operations
    {
        return Err("追加普通索引须保持应用身份和原操作不变".into());
    }
    let at = previous
        .models
        .iter()
        .position(|m| m.module_id == module_id && m.id == model_id)
        .ok_or("找不到指定提供方的原模型")?;
    if previous.models.len() != next.models.len()
        || previous.models[..at] != next.models[..at]
        || previous.models[at + 1..] != next.models[at + 1..]
    {
        return Err("追加普通索引不能改变其他模型或模型顺序".into());
    }
    let old = &previous.models[at];
    let model = &next.models[at];
    let mut retained = model.clone();
    let group = retained.indexes.pop().ok_or("缺少新增的普通索引")?;
    if &retained != old || !has_current_system_fields(model) {
        return Err("只能在原有普通索引末尾追加一组，须保留字段、关系、约束和原索引".into());
    }
    let [member] = group.fields.as_slice() else {
        return Err("本次仅支持单列普通索引".into());
    };
    if group.predicate.is_some() || member.field_id != field_id {
        return Err("新增索引须为指定字段的无条件普通索引".into());
    }
    let field = model
        .fields
        .iter()
        .find(|f| f.id == field_id && f.kind == FieldKind::Reference && !f.nullable)
        .ok_or("索引列须为本模型直接声明的非空外键")?;
    let span = &group.span;
    if span.file != model.span.file
        || member.span.file != span.file
        || span.start >= member.span.start
        || member.span.start >= member.span.end
        || member.span.end >= span.end
        || model.fields.iter().any(|f| f.span.end > span.start)
        || old.indexes.iter().any(|g| g.span.end > span.start)
        || old
            .unique
            .iter()
            .any(|g| g.span.start < span.end && span.start < g.span.end)
    {
        return Err("新增索引位置须对应本模型索引列表末尾的独立声明".into());
    }
    // 仅核对全表键序。其他组合的后续列和部分唯一都不提供相同的首列覆盖。
    if old.indexes.iter().chain(&old.unique).any(|g| {
        g.predicate.is_none() && g.fields.first().is_some_and(|key| key.field_id == field_id)
    }) {
        return Err("原声明已有相同首列的全表索引，须另行核对新增成本".into());
    }
    Ok(IndexExtension { model, field })
}
