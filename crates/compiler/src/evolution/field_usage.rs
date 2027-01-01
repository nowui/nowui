//! 单份已重读计划中的静态用途。不代表授权、实际执行或其他部署已退出。
use super::index;
use nowui_ir::{Action, ApiPlan, Field, FieldKind, KeyGroup, KeyPredicate, Model, Operation};

#[derive(Debug)]
pub struct FieldUsage<'a> {
    pub model: &'a Model,
    pub field: &'a Field,
    /// 按装配顺序保留根操作。实际提供方及主子、分支位置沿操作本身核对。
    pub operations: Vec<&'a Operation>,
    /// 包括唯一组的键成员和条件字段。
    pub unique: Vec<&'a KeyGroup>,
    pub indexes: Vec<&'a KeyGroup>,
    /// 直接引用本主键的子模型和外键。
    pub referenced_by: Vec<(&'a Model, &'a Field)>,
    pub currency_users: Vec<&'a Field>,
}

pub(super) fn uses_field(group: &KeyGroup, id: &str) -> bool {
    group.fields.iter().any(|member| member.field_id == id)
        || matches!(&group.predicate, Some(KeyPredicate::IsNull { field_id, .. }) if field_id == id)
}

/// None 表示本计划未收录该字段，不能用来证明没有使用者。已知身份归属冲突则拒绝。
pub fn field_usage<'a>(
    plan: &'a ApiPlan,
    module_id: &str,
    model_id: &str,
    field_id: &str,
) -> Result<Option<FieldUsage<'a>>, String> {
    // 先核输入本身，避免将拼错身份或借用其他模型的系统列误报为未收录。
    let canonical = |id: &str| nowui_ir::uuid_v4(id) && !id.bytes().any(|b| b.is_ascii_uppercase());
    if !canonical(module_id)
        || !canonical(model_id)
        || !(canonical(field_id) || crate::model::is_system_field_id(model_id, field_id))
    {
        return Err("请使用小写 UUIDv4 或由指定模型派生的系统字段身份".into());
    }
    let mut selected = None;
    for model in &plan.models {
        if model.id == model_id && model.module_id != module_id {
            return Err("模型永久身份与指定提供方不符".into());
        }
        if let Some(field) = model.fields.iter().find(|f| f.id == field_id) {
            if model.id != model_id {
                return Err("字段永久身份与指定模型不符".into());
            }
            selected = Some((model, field));
        }
    }
    // 与 diff 共用字段依赖，包括创建默认值、隐含写入及跨包转调。
    let uses = index(plan);
    let Some((model, field)) = selected else {
        // 锁是操作上的绑定，未作为独立变更项存入演进索引。
        let lock_conflict = plan.operations.iter().any(|op| {
            let id = match &op.action {
                Action::Delete(delete) => delete.lock.as_ref().map(|lock| lock.id.as_str()),
                Action::CollectionSave(save) => Some(save.lock.id.as_str()),
                _ => None,
            };
            id.is_some_and(|id| [module_id, model_id, field_id].contains(&id))
        });
        if lock_conflict
            || model_id == field_id
            || module_id == model_id
            || module_id == field_id
            || plan.assembly.project.id == model_id
            || plan.assembly.project.id == field_id
            || uses.keys().any(|(kind, id)| {
                id == field_id
                    || (id == model_id && *kind != "model")
                    || (id == module_id && *kind != "module")
            })
        {
            return Err("永久身份已被其他种类的声明使用".into());
        }
        return Ok(None);
    };
    let entry = uses
        .get(&("field", field.id.clone()))
        .ok_or("字段用途未收录")?;
    let operations = plan
        .operations
        .iter()
        .filter(|op| entry.operations.contains(&op.id))
        .collect();
    let mut referenced_by = Vec::new();
    if field.kind == FieldKind::PrimaryKey {
        for child in plan.models.iter().filter(|m| m.module_id == module_id) {
            for foreign in &child.fields {
                if foreign.kind == FieldKind::Reference
                    && foreign.references.as_ref() == Some(&model.name)
                {
                    referenced_by.push((child, foreign));
                }
            }
        }
    }
    let currency_users = model
        .fields
        .iter()
        .filter(|f| {
            f.decimal
                .as_ref()
                .and_then(|d| d.currency.as_ref())
                .is_some_and(|c| c.field_id == field.id)
        })
        .collect();
    Ok(Some(FieldUsage {
        model,
        field,
        operations,
        unique: model
            .unique
            .iter()
            .filter(|group| uses_field(group, field_id))
            .collect(),
        indexes: model
            .indexes
            .iter()
            .filter(|group| uses_field(group, field_id))
            .collect(),
        referenced_by,
        currency_users,
    }))
}
