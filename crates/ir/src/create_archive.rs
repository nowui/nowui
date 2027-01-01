//! 创建回执按原合同核对。只比较已核的两份计划，不提供历史访问或执行能力。
use crate::{
    Action, ApiPlan, Assembly, Create, KeyPredicate, Model, Operation, ServiceCall, SourceSpan,
};

impl ApiPlan {
    /// 旧版在前。两端须先分别通过编译器重读，或运行时摘要与装载核验。
    /// 受信宿主另核部署、安装、连续历史、规范化版本及当前主体的完整核对资格。
    pub fn check_create_archive(
        &self,
        next: &ApiPlan,
        application_id: &str,
        operation_id: &str,
    ) -> Result<(), String> {
        if self.build_id == next.build_id {
            return Err("跨版创建合同核对需要两个不同的构建".into());
        }
        let old = self.archive_root(application_id, operation_id)?;
        let new = next.archive_root(application_id, operation_id)?;
        if self.max_request_bytes != next.max_request_bytes
            || assembly(&self.assembly) != assembly(&next.assembly)
            || self.operations.len() != next.operations.len()
            || !self
                .operations
                .iter()
                .zip(&next.operations)
                .all(|(a, b)| same_root(a, b))
        {
            return Err("创建回执的应用装配、操作来源或请求上限已改变".into());
        }
        // 缺项可能使用未列在 values 中的创建默认值，须连同模型原列一起比较。
        if self
            .models
            .iter()
            .map(model)
            .ne(next.models.iter().map(model))
        {
            return Err("创建回执依赖的模型、字段或约束已改变".into());
        }
        if contract(old) != contract(new) {
            return Err("创建的父子输入、生成键来源或有序结果已改变".into());
        }
        Ok(())
    }

    fn archive_root(&self, application_id: &str, operation_id: &str) -> Result<&Create, String> {
        if self.assembly.application.id != application_id
            || self.has_access_exceptions()
            || self.requires_protection()
        {
            return Err("创建回执须属于指定应用的普通装配，且不能有访问例外".into());
        }
        let mut receipts = self.operations.iter().filter(|op| match &op.action {
            Action::Create(_) => true,
            Action::Command(c) => c.recovery.is_some(),
            _ => false,
        });
        let op = receipts.next().ok_or("缺少创建回执根操作")?;
        let Action::Create(create) = &op.action else {
            return Err("回执根操作须为父子创建".into());
        };
        if receipts.next().is_some() || op.id != operation_id || !op.service_calls.is_empty() {
            return Err("仅支持指定根直接创建，不能合选其他回执命令".into());
        }
        // 装载时按身份匹配成员，此处还须确认应用的实际选用顺序和导入来源。
        let mut selected: Vec<_> = self
            .assembly
            .groups
            .iter()
            .filter_map(|g| Some((g.selected_at.as_ref()?.start, g)))
            .collect();
        selected.sort_by_key(|(start, _)| *start);
        let mut operations = self.operations.iter();
        for (_, group) in selected {
            self.assembly
                .check_group_source(group)
                .map_err(|(_, reason)| reason)?;
            for member in &group.members {
                let op = operations.next().ok_or("选用集合缺少实际根操作")?;
                if group.module_id != op.module_id
                    || member.id != op.id
                    || member.name != op.name
                    || member.declaration != op.span
                {
                    return Err("选用顺序、模块或操作声明来源不符".into());
                }
            }
        }
        if operations.next().is_some() {
            return Err("根操作缺少实际选用来源".into());
        }
        Ok(create)
    }
}

// 只在比较副本中移除文件内偏移。保留源文件和原字段的全部身份，新增字段默认参与比较。
fn clear_offsets(site: &mut SourceSpan) {
    site.start = 0;
    site.end = 0;
}

fn assembly(source: &Assembly) -> Assembly {
    let mut a = source.clone();
    clear_offsets(&mut a.application.span);
    for import in &mut a.imports {
        clear_offsets(&mut import.span);
    }
    for group in &mut a.groups {
        clear_offsets(&mut group.span);
        if let Some(site) = &mut group.selected_at {
            clear_offsets(site);
        }
        for member in &mut group.members {
            clear_offsets(&mut member.span);
            clear_offsets(&mut member.declaration);
        }
    }
    a
}

fn same_root(a: &Operation, b: &Operation) -> bool {
    fn call(site: &ServiceCall) -> ServiceCall {
        let mut c = site.clone();
        clear_offsets(&mut c.declaration);
        clear_offsets(&mut c.call);
        clear_offsets(&mut c.argument);
        clear_offsets(&mut c.parameter);
        if let Some(lock) = &mut c.lock {
            clear_offsets(&mut lock.argument);
            clear_offsets(&mut lock.parameter);
            clear_offsets(&mut lock.type_span);
        }
        c
    }
    a.module_id == b.module_id
        && a.id == b.id
        && a.name == b.name
        && a.span.file == b.span.file
        && a.execute.file == b.execute.file
        && a.service_calls
            .iter()
            .map(call)
            .eq(b.service_calls.iter().map(call))
}

fn model(source: &Model) -> Model {
    let mut m = source.clone();
    clear_offsets(&mut m.span);
    for f in &mut m.fields {
        clear_offsets(&mut f.span);
        for value in &mut f.enum_values {
            clear_offsets(&mut value.span);
        }
        f.enum_values.sort_by(|a, b| a.key.cmp(&b.key));
        if let Some(currency) = f.decimal.as_mut().and_then(|d| d.currency.as_mut()) {
            clear_offsets(&mut currency.span);
        }
    }
    for group in m.unique.iter_mut().chain(&mut m.indexes) {
        clear_offsets(&mut group.span);
        for member in &mut group.fields {
            clear_offsets(&mut member.span);
        }
        if let Some(KeyPredicate::IsNull {
            span, field_span, ..
        }) = &mut group.predicate
        {
            clear_offsets(span);
            clear_offsets(field_span);
        }
    }
    m
}

fn contract(source: &Create) -> Create {
    let mut c = source.clone();
    for insert in [&mut c.parent, &mut c.child] {
        clear_offsets(&mut insert.span);
        clear_offsets(&mut insert.execute);
        for value in &mut insert.values {
            clear_offsets(&mut value.span);
            clear_offsets(&mut value.input_span);
            if let Some(rule) = &mut value.input_constraint {
                clear_offsets(&mut rule.span);
                clear_offsets(&mut rule.source_span);
            }
        }
    }
    clear_offsets(&mut c.path.span);
    clear_offsets(&mut c.path.key_span);
    clear_offsets(&mut c.foreign_key.span);
    clear_offsets(&mut c.result.span);
    clear_offsets(&mut c.result.return_span);
    for field in &mut c.result.projection {
        clear_offsets(&mut field.span);
        clear_offsets(&mut field.field.span);
    }
    clear_offsets(&mut c.recovery_span);
    clear_offsets(&mut c.sites.flatten);
    clear_offsets(&mut c.sites.parent_key);
    clear_offsets(&mut c.sites.child_guard);
    c
}
