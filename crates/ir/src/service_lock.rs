//! 核对已选根操作跨包传递锁的来源。授权与实际锁定仍由运行时独立核实。
use crate::{Action, ApiPlan, Assembly, DeleteLock, Operation, Package, ServiceCall, SourceSpan};
use std::collections::{HashMap, HashSet};

type Error<'a> = (&'a SourceSpan, &'static str);

fn ordinary_path(path: &str) -> bool {
    !path.contains(['\\', ':', '?', '#', '%'])
        && !path.contains(char::is_control)
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

// 计划中的包清单可以从应用目录向上定位。包内源码及公开子路径不能再向上跳。
pub(super) fn source<'a>(package: &Package, span: &'a SourceSpan) -> Result<&'a str, Error<'a>> {
    let manifest = &package.manifest;
    let file = manifest
        .strip_suffix("package.json")
        .filter(|base| base.is_empty() || base.ends_with('/'))
        .and_then(|base| span.file.strip_prefix(base))
        .filter(|file| ordinary_path(file) && ordinary_path(manifest.trim_start_matches("../")));
    file.ok_or((span, "源码位置不属于声明的模块"))
}

fn check_imports<'a>(
    assembly: &'a Assembly,
    op: &'a Operation,
    call: &'a ServiceCall,
    lock: &'a DeleteLock,
) -> Result<(), Error<'a>> {
    let find = |id: &str| assembly.modules.iter().find(|m| m.id == id);
    let root = find(&op.module_id).ok_or((&op.span, "找不到带锁根操作的模块"))?;
    let provider =
        find(&call.module_id).ok_or((&call.declaration, "找不到锁和删除服务的提供方"))?;
    source(root, &op.span)?;
    if source(provider, &lock.declaration_span)? != "locks.ts" {
        return Err((&lock.declaration_span, "锁声明须来自提供方的 locks.ts"));
    }
    for span in [&call.declaration, &lock.foreign_key.span] {
        let file = source(provider, span)?;
        if file == "api.ts" || file.starts_with("api/") {
            return Err((span, "删除服务和请求外键不能依赖入口专属声明"));
        }
    }
    let direct = |file: &str| {
        assembly.imports.iter().find(|site| {
            !site.reexport
                && site.consumer_id == root.id
                && site.provider_id == provider.id
                && site.span.file == op.span.file
                && site.target == file
        })
    };
    let service =
        direct(&call.declaration.file).ok_or((&call.call, "缺少删除服务的直接公开导入"))?;
    let resource =
        direct(&lock.declaration_span.file).ok_or((&lock.call_span, "缺少参数锁的直接公开导入"))?;
    for site in [service, resource] {
        let path = site
            .specifier
            .strip_prefix(&provider.name)
            .and_then(|s| s.strip_prefix('/'));
        if !path.is_some_and(ordinary_path)
            || site.specifier.contains(char::is_whitespace)
            || site.span.start >= site.span.end
            || site.span.end > op.span.start
        {
            return Err((&site.span, "服务和锁须从提供方的有效公开子路径直接导入"));
        }
    }
    if service.specifier == resource.specifier
        || service.span.start < resource.span.end && resource.span.start < service.span.end
    {
        return Err((&resource.span, "服务和锁的公开导入须分别对应各自声明"));
    }
    Ok(())
}

impl ApiPlan {
    /// 先查所有操作上的锁参数位置，再核对跨包锁的提供方、声明身份和公开导入。
    pub fn check_service_locks(&self) -> Result<(), (&SourceSpan, &'static str)> {
        let mut has_services = false;
        for op in &self.operations {
            if let Some(span) = op.invalid_lock_span() {
                return Err((span, "参数锁声明、服务转交或删除链的绑定及源码位置不一致"));
            }
            has_services |= !op.service_calls.is_empty();
        }
        if !has_services {
            return Ok(());
        }

        // 普通服务与带锁服务共用永久身份，多个入口只能复用同一个真实声明。
        let assembly = &self.assembly;
        let mut reserved = HashSet::from([&assembly.application.id, &assembly.project.id]);
        reserved.extend(assembly.modules.iter().map(|m| &m.id));
        for group in &assembly.groups {
            reserved.extend(group.members.iter().map(|m| &m.id));
        }
        for model in &self.models {
            reserved.insert(&model.id);
            reserved.extend(model.fields.iter().map(|f| &f.id));
        }
        for op in &self.operations {
            reserved.insert(&op.id);
            if let Action::CollectionSave(save) = &op.action {
                reserved.insert(&save.lock.id);
            }
            if let Action::Delete(delete) = &op.action
                && let Some(lock) = &delete.lock
            {
                reserved.insert(&lock.id);
            }
        }

        let mut definitions = HashMap::new();
        let mut names = HashMap::new();
        for op in &self.operations {
            let Some(call) = op.service_calls.first() else {
                continue;
            };
            let Some(id) = &call.service_id else { continue };
            if !crate::uuid_v4(id) || id.bytes().any(|b| b.is_ascii_uppercase()) {
                return Err((&call.declaration, "服务永久身份须为小写 UUIDv4"));
            }
            let definition = (
                &call.module_id,
                &call.name,
                &call.declaration,
                &call.parameter,
                call.lock
                    .as_deref()
                    .map(|l| (&l.lock_id, &l.parameter, &l.type_span)),
            );
            if reserved.contains(id)
                || definitions
                    .insert(id, definition)
                    .is_some_and(|previous| previous != definition)
                || names
                    .insert((&call.module_id, &call.name), id)
                    .is_some_and(|previous| previous != id)
            {
                return Err((&call.declaration, "服务永久身份与其他声明冲突"));
            }
            if let Action::Delete(delete) = &op.action
                && let Some(lock) = &delete.lock
            {
                check_imports(assembly, op, call, lock)?;
            }
        }
        Ok(())
    }
}
