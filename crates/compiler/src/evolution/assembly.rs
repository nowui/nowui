//! 迁移执行前核对两版装配。编辑可以移动文件内的源码位置，不能替换声明的来源。
use nowui_ir::{ApiPlan, ImportSite, OperationGroup, ServiceCall};

fn same_entries<T>(old: &[T], new: &[T], same: fn(&T, &T) -> bool) -> bool {
    old.len() == new.len() && old.iter().zip(new).all(|(a, b)| same(a, b))
}

fn same_import(a: &ImportSite, b: &ImportSite) -> bool {
    a.consumer_id == b.consumer_id
        && a.provider_id == b.provider_id
        && a.specifier == b.specifier
        && a.target == b.target
        && a.reexport == b.reexport
        && a.span.file == b.span.file
}

fn same_group(a: &OperationGroup, b: &OperationGroup) -> bool {
    a.module_id == b.module_id
        && a.name == b.name
        && a.span.file == b.span.file
        && a.selected_at.as_ref().map(|s| &s.file) == b.selected_at.as_ref().map(|s| &s.file)
        && same_entries(&a.members, &b.members, |x, y| {
            x.id == y.id
                && x.name == y.name
                && x.span.file == y.span.file
                && x.declaration.file == y.declaration.file
        })
}

fn same_call(a: &ServiceCall, b: &ServiceCall) -> bool {
    a.module_id == b.module_id
        && a.service_id == b.service_id
        && a.name == b.name
        && a.declaration.file == b.declaration.file
        && a.call.file == b.call.file
        && a.argument.file == b.argument.file
        && a.parameter.file == b.parameter.file
        && match (&a.lock, &b.lock) {
            (None, None) => true,
            (Some(x), Some(y)) => {
                x.lock_id == y.lock_id
                    && x.slot == y.slot
                    && x.argument.file == y.argument.file
                    && x.parameter.file == y.parameter.file
                    && x.type_span.file == y.type_span.file
            }
            _ => false,
        }
}

// 按根声明的永久身份比较，不把源码移动或选用顺序变化当成访问要求改变。
pub(super) fn access_changed(previous: &ApiPlan, next: &ApiPlan) -> bool {
    fn exceptions(
        plan: &ApiPlan,
    ) -> std::collections::BTreeMap<(&str, &str), nowui_ir::AccessMode> {
        plan.operations
            .iter()
            .filter_map(|op| {
                Some((
                    (op.module_id.as_str(), op.id.as_str()),
                    op.access.as_ref()?.mode,
                ))
            })
            .collect()
    }
    exceptions(previous) != exceptions(next)
}

/// 两份计划须先用 `read_plan` 核验。这里只检查装配，模型、操作语义与迁移权限须另核。
pub fn check_migration_assembly(previous: &ApiPlan, next: &ApiPlan) -> Result<(), String> {
    if previous.requires_protection() || next.requires_protection() {
        return Err("受保护计划不得使用普通结构迁移或回退".into());
    }
    if access_changed(previous, next) {
        return Err("根操作的访问要求已改变，须独立核准".into());
    }
    let a = &previous.assembly;
    let b = &next.assembly;
    if a.project != b.project
        || a.application.id != b.application.id
        || a.application.span.file != b.application.span.file
    {
        return Err("工程、应用身份或入口文件已改变".into());
    }
    if a.sdk_version != b.sdk_version || a.sdk_abi != b.sdk_abi {
        return Err("SDK 版本或公开声明已改变".into());
    }
    if previous.max_request_bytes != next.max_request_bytes {
        return Err("请求体上限已改变".into());
    }
    if a.modules != b.modules || !same_entries(&a.imports, &b.imports, same_import) {
        return Err("模块或实际导入关系已改变".into());
    }
    if !same_entries(&a.groups, &b.groups, same_group) {
        return Err("操作集合、选用范围或成员已改变".into());
    }
    if !same_entries(&previous.operations, &next.operations, |x, y| {
        x.module_id == y.module_id
            && x.id == y.id
            && x.name == y.name
            && x.span.file == y.span.file
            && x.execute.file == y.execute.file
            && same_entries(&x.service_calls, &y.service_calls, same_call)
    }) {
        return Err("根操作、选用顺序或服务调用链已改变".into());
    }
    Ok(())
}

#[test]
fn changed_import_binding_is_distinct_from_a_moved_span() {
    let old = ImportSite {
        consumer_id: "a".into(),
        provider_id: "b".into(),
        specifier: "./b.js".into(),
        target: "b.ts".into(),
        reexport: false,
        span: nowui_ir::SourceSpan {
            file: "a.ts".into(),
            start: 1,
            end: 7,
        },
    };
    let mut next = old.clone();
    next.span.start += 10;
    next.span.end += 10;
    assert!(same_import(&old, &next));
    next.reexport = true;
    assert!(!same_import(&old, &next));
    next.reexport = false;
    next.provider_id = "c".into();
    assert!(!same_import(&old, &next));
}
