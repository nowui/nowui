//! 只核对同一模型内的文本扩列声明。复制来源由调用方指定，不能从同型字段推断。
use super::{check_migration_assembly, index};
use crate::model::has_current_system_fields;
use nowui_ir::{Action, ApiPlan, Field, FieldDefault, FieldKind, KeyPredicate, Model};

#[derive(Debug)]
pub struct TextExtension<'a> {
    /// 目标计划中的模型。旧列来自上版，新列来自目标版。
    pub model: &'a Model,
    pub source: &'a Field,
    pub target: &'a Field,
}

fn ordinary_text(model: &Model, field: &Field) -> bool {
    field.kind == FieldKind::Text
        && field.nullable
        && field.default == Some(FieldDefault::Null)
        && !model.unique.iter().chain(&model.indexes).any(|group| {
            group.fields.iter().any(|key| key.field_id == field.id)
                || matches!(&group.predicate, Some(KeyPredicate::IsNull { field_id, .. }) if *field_id == field.id)
        })
}

/// 两份计划须先经 `read_plan` 核验。只允许在普通字段末尾追加一列。
/// 调用方另核原件、批准范围、账本、目标库及每批实际执行结果。
pub fn check_text_extension<'a>(
    previous: &'a ApiPlan,
    next: &'a ApiPlan,
    application_id: &str,
    module_id: &str,
    model_id: &str,
    source_field_id: &str,
    target_field_id: &str,
) -> Result<TextExtension<'a>, String> {
    check_migration_assembly(previous, next)?;
    if previous.assembly.application.id != application_id {
        return Err("扩列应用身份不符".into());
    }
    if previous.operations != next.operations {
        return Err("扩列时原有操作须保持不变".into());
    }
    let index = previous
        .models
        .iter()
        .position(|m| m.module_id == module_id && m.id == model_id)
        .ok_or("在选用范围内找不到指定模块的原模型")?;
    if previous.models.len() != next.models.len()
        || previous.models[..index] != next.models[..index]
        || previous.models[index + 1..] != next.models[index + 1..]
    {
        return Err("扩列时不能改变其他模型或模型顺序".into());
    }
    let old = &previous.models[index];
    let model = &next.models[index];
    if !has_current_system_fields(old)
        || !has_current_system_fields(model)
        || model.fields.len() != old.fields.len() + 1
        || model.fields.len() > 64
    {
        return Err("扩列须保留完整系统列，只新增一列且总数不超过 64".into());
    }
    let source = old
        .fields
        .iter()
        .find(|f| f.id == source_field_id)
        .ok_or("原模型中找不到指定来源字段")?;
    let at = model
        .fields
        .iter()
        .rposition(|f| !f.kind.is_system())
        .ok_or("目标模型缺少普通字段")?;
    let target = &model.fields[at];
    if target.id != target_field_id
        || target.span.file != model.span.file
        || target.span.start >= target.span.end
        || model.fields[..at]
            .iter()
            .any(|f| f.span.end > target.span.start)
    {
        return Err("新增字段须按指定身份声明在同一模型的普通字段末尾".into());
    }

    // 直接对照声明，避免逐项挑选属性时漏掉新的约束或绑定。
    let mut retained = model.clone();
    retained.fields.remove(at);
    if &retained != old {
        return Err("扩列时原模型、字段顺序和约束须保持不变".into());
    }
    text_pair(model, source, target)
}

fn text_pair<'a>(
    model: &'a Model,
    source: &'a Field,
    target: &'a Field,
) -> Result<TextExtension<'a>, String> {
    if source.id == target.id
        || !ordinary_text(model, source)
        || !ordinary_text(model, target)
        || source.max_length != target.max_length
    {
        return Err("来源与新增列须为等长可空文本，显式默认空值且不参与键、条件唯一或索引".into());
    }
    Ok(TextExtension {
        model,
        source,
        target,
    })
}

/// 两版均须由 read_plan 核验。只允许一处直接分页投影和一处集合赋值同时切换。
/// 执行端另核扩列账本、已回填数据、所有写入者和本次批准范围。
pub fn check_text_switch<'a>(
    previous: &'a ApiPlan,
    next: &'a ApiPlan,
    application_id: &str,
    module_id: &str,
    model_id: &str,
    source_field_id: &str,
    target_field_id: &str,
) -> Result<TextExtension<'a>, String> {
    check_migration_assembly(previous, next)?;
    if previous.assembly.application.id != application_id || previous.models != next.models {
        return Err("读写切换须属于同一应用，并保持已扩列的模型和字段声明不变".into());
    }
    let at = previous
        .models
        .iter()
        .position(|m| m.module_id == module_id && m.id == model_id)
        .ok_or("找不到指定提供方的已扩列模型")?;
    let model = &next.models[at];
    let source = previous.models[at]
        .fields
        .iter()
        .find(|f| f.id == source_field_id)
        .ok_or("找不到指定的原字段")?;
    let target = model
        .fields
        .iter()
        .rfind(|f| !f.kind.is_system())
        .filter(|f| f.id == target_field_id && has_current_system_fields(model))
        .ok_or("指定的新字段须为系统列之前最后追加的普通字段")?;
    let pair = text_pair(model, source, target)?;

    // 复用演进中的字段用途，覆盖筛选、排序、关联取值和隐含创建默认值。
    for (plan, unused) in [(previous, target), (next, source)] {
        let uses = index(plan);
        if !uses
            .get(&("field", unused.id.clone()))
            .is_some_and(|item| item.operations.is_empty())
        {
            return Err("切换前新列须未使用，切换后旧列不得保留其他用途".into());
        }
    }

    // 从旧操作只替换两处已核实的来源，再逐项对照整个操作，拒绝夹带其他变更。
    let mut reads = 0;
    let mut writes = 0;
    for (old, new) in previous.operations.iter().zip(&next.operations) {
        if old == new {
            continue;
        }
        if old.module_id != module_id || !old.service_calls.is_empty() {
            return Err("读写切换只支持本模块直接声明的操作".into());
        }
        let mut expected = old.clone();
        match &mut expected.action {
            Action::Query(query) if query.model == model.name => {
                for projection in &mut query.projection {
                    let field = &mut projection.field;
                    if field.model == model.name
                        && field.via.is_none()
                        && field.field == source.name
                    {
                        field.field.clone_from(&target.name);
                        reads += 1;
                    }
                }
            }
            Action::Command(command) if command.model == model.name => {
                for assignment in &mut command.set {
                    if assignment.field == source.name {
                        assignment.field.clone_from(&target.name);
                        if let Some(rule) = &mut assignment.input_constraint {
                            rule.field_id.clone_from(&target.id);
                        }
                        writes += 1;
                    }
                }
            }
            _ => return Err("仅支持普通分页直接投影和集合更新赋值切换".into()),
        }
        if &expected != new {
            return Err("切换不能改变公开别名、请求路径、限制或其他操作内容".into());
        }
    }
    if (reads, writes) != (1, 1) {
        return Err("须同时切换一处直接投影和一处集合赋值".into());
    }
    Ok(pair)
}
