//! 写入计划按原项绑定输入。根操作持有授权和事务，分支没有独立入口。
use super::{
    Action, ApiPlan, Assignment, Command, FieldRef, InputConstraint, Model, Operation, OrderBy,
    Projection, Recovery, SourceSpan,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub(super) fn invalid_sequence<'a>(
    sites: impl IntoIterator<Item = &'a SourceSpan>,
) -> Option<&'a SourceSpan> {
    let mut sites = sites.into_iter();
    let first = sites.next()?;
    let mut end = 0;
    for span in std::iter::once(first).chain(sites) {
        if span.file.is_empty()
            || span.file != first.file
            || span.start < end
            || span.start >= span.end
        {
            return Some(span);
        }
        end = span.end;
    }
    None
}

impl ApiPlan {
    /// 核对源码声明与回执要求的对应关系，不证明服务端已提供恢复能力。
    pub fn check_recovery(&self) -> Result<(), (&SourceSpan, &'static str)> {
        for op in &self.operations {
            let (span, input) = match &op.action {
                Action::Command(command) => match (command.recovery, &command.recovery_span) {
                    (None, None) => continue,
                    (Some(Recovery::Receipt), Some(span)) => (span, &command.span),
                    (Some(_), None) => return Err((&op.span, "回执命令缺少声明位置")),
                    (None, Some(span)) => return Err((span, "普通命令不能保留回执声明位置")),
                },
                Action::Create(create) => (&create.recovery_span, &create.parent.span),
                Action::VariantCommand(variant) => {
                    for branch in &variant.branches {
                        if branch.command.recovery.is_some()
                            || branch.command.recovery_span.is_some()
                        {
                            return Err((&branch.span, "互斥分支不能声明回执"));
                        }
                    }
                    continue;
                }
                _ => continue,
            };
            let owner = self
                .assembly
                .modules
                .iter()
                .find(|m| m.id == op.module_id)
                .ok_or((span, "回执声明缺少根操作所属模块"))?;
            super::service_lock::source(owner, span)?;
            // 字符串允许转义。声明必须在根标识符之后、写入链之前。
            if !op.service_calls.is_empty()
                || invalid_sequence([&op.span, span, input, &op.execute]).is_some()
                || span.start == op.span.end
                || span.end == input.start
                || span.end - span.start < r#""receipt""#.len() as u32
                || op
                    .access
                    .as_ref()
                    .is_some_and(|access| super::bounded::overlaps(&access.span, span))
            {
                return Err((span, "回执须定位到根操作声明与写入链之间的独立字符串字面量"));
            }
            match &op.action {
                Action::Command(command) => {
                    if let Some(site) = command.invalid_update_span(span, &op.execute) {
                        return Err((site, "回执更新的原项、赋值和守卫须位于本次写入链内"));
                    }
                }
                Action::Create(create) => {
                    if let Some(site) = create.invalid_sites(&op.execute) {
                        return Err((
                            site,
                            "创建须按原父项写入、展开子项、子项写入和返回结果的顺序定位",
                        ));
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}

// 原项属性访问位于赋值或严格等值的右侧，末端与外层表达式一致。
fn invalid_rhs<'a>(outer: &SourceSpan, input: &'a SourceSpan) -> Option<&'a SourceSpan> {
    (input.file != outer.file
        || input.start <= outer.start
        || input.start >= input.end
        || input.end != outer.end)
        .then_some(input)
}

fn invalid_input_span(item: &Assignment) -> Option<&SourceSpan> {
    invalid_rhs(&item.span, &item.input_span)
}

impl Create {
    fn invalid_sites<'a>(&'a self, execute: &'a SourceSpan) -> Option<&'a SourceSpan> {
        if execute != &self.parent.execute {
            return Some(&self.parent.execute);
        }
        let sites = [
            &self.parent.span,
            execute,
            &self.sites.flatten,
            &self.child.span,
            &self.sites.parent_key,
            &self.sites.child_guard,
            &self.child.execute,
            &self.result.return_span,
        ];
        invalid_sequence(sites)
            .or_else(|| invalid_rhs(&self.path.span, &self.path.key_span))
            .or_else(|| {
                self.parent
                    .invalid_values(&self.parent.span, &self.path.span)
            })
            .or_else(|| {
                self.child
                    .invalid_values(&self.sites.child_guard, &self.foreign_key.span)
            })
    }
}

impl Insert {
    fn invalid_values<'a>(
        &'a self,
        start: &'a SourceSpan,
        generated: &'a SourceSpan,
    ) -> Option<&'a SourceSpan> {
        // 生成列可与普通赋值换序，但不能占用同一位置。
        let sites = std::iter::once(start)
            .chain(self.values.iter().map(|value| &value.span))
            .chain([&self.execute]);
        invalid_sequence([start, generated, &self.execute])
            .or_else(|| invalid_sequence(sites))
            .or_else(|| {
                self.values.iter().find_map(|value| {
                    if super::bounded::overlaps(&value.span, generated) {
                        return Some(&value.span);
                    }
                    invalid_rhs(&value.span, &value.input_span)
                })
            })
    }
}

impl Command {
    /// 各项比较允许换序，须分别位于本次 set 之后、execute 之前。
    pub fn invalid_precondition_span<'a>(
        &'a self,
        declaration: &'a SourceSpan,
        execute: &'a SourceSpan,
    ) -> Option<&'a SourceSpan> {
        self.precondition.as_ref()?;
        self.invalid_update_span(declaration, execute)
    }

    pub(super) fn invalid_update_span<'a>(
        &'a self,
        declaration: &'a SourceSpan,
        execute: &'a SourceSpan,
    ) -> Option<&'a SourceSpan> {
        let mut guards = [
            Some(&self.key.span),
            Some(&self.version.span),
            self.precondition.as_ref().map(|state| &state.span),
        ];
        guards.sort_by_key(|span| span.map(|s| s.start));
        let sites = [declaration, &self.span]
            .into_iter()
            .chain(self.set.iter().map(|item| &item.span))
            .chain(guards.into_iter().flatten())
            .chain([execute]);
        if let Some(span) = invalid_sequence(sites) {
            return Some(span);
        }
        if let Some(span) = self
            .set
            .iter()
            .chain([&self.key, &self.version])
            .find_map(invalid_input_span)
        {
            return Some(span);
        }
        let state = self.precondition.as_deref()?;
        let field = &state.field.span;
        if field.file != state.span.file
            || field.start != state.span.start
            || field.start >= field.end
            || field.end >= state.span.end
        {
            return Some(field);
        }
        None
    }
}

/// 根命令唯一的公开结果数组。每行均须与核实过的原项一一对应。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandResult {
    pub name: String,
    /// Response 中的数组字段声明。
    pub span: SourceSpan,
    /// return 对象中产生数组值的表达式。
    pub return_span: SourceSpan,
    pub max_items: u32,
    pub projection: Vec<Projection>,
    /// 创建沿用原父项顺序并省略此项。更新按原主键升序交付。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_by: Option<OrderBy>,
    /// 只在更新后读回时出现，实际主键身份沿用本次 command.key。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_back: Option<ReadBackSites>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadBackSites {
    /// 从原项收集主键的表达式。
    pub input_key_span: SourceSpan,
    /// 在 includes 中筛选目标行主键的表达式。
    pub key_span: SourceSpan,
    /// 读回链的 list 方法名。
    pub execute: SourceSpan,
}

/// 同一批按 source 下的 tag 选择一支，顺序为 if 命中、else 余支。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VariantCommand {
    pub source: String,
    pub tag: String,
    /// Field.variant 调用及判别字段名的原文位置。
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub branches: [VariantBranch; 2],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VariantBranch {
    pub name: String,
    /// 分支声明键与本支的实际执行点。
    pub span: SourceSpan,
    pub execute: SourceSpan,
    /// source.items[i] 内主键、旧版本及本支全部赋值均必传。可空性按字段合同核对。
    pub command: Command,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Create {
    /// 原父项路径为 parent.items[i]，其生成键与原项一一绑定。
    pub parent: Insert,
    /// 原子项路径为 parent.items[i].child.items[j]，保留所属父项及字段出现性。
    pub child: Insert,
    /// 所有父项与子项合计不得超过该上限。子项总数为零时跳过子表写入。
    pub max_total_items: u32,
    /// 父表文本列由常量前缀和本项生成键拼接。
    pub path: KeyPrefix,
    /// 子表外键只取所属父项的生成键。
    pub foreign_key: FieldRef,
    pub result: CommandResult,
    /// 声明的恢复要求，实际恢复能力另行核验。
    pub recovery: Recovery,
    pub recovery_span: SourceSpan,
    pub sites: CreateSites,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Insert {
    pub model: String,
    pub items: String,
    pub min_items: u32,
    pub max_items: u32,
    pub key: String,
    pub values: Vec<InsertValue>,
    pub span: SourceSpan,
    pub execute: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InsertValue {
    pub field: String,
    pub input: String,
    /// 仅输入未提供时采用模型创建默认值。显式 null、false、0 按原值检查。
    pub optional: bool,
    pub input_span: SourceSpan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_constraint: Option<Box<InputConstraint>>,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyPrefix {
    pub field: String,
    pub prefix: String,
    pub key_span: SourceSpan,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateSites {
    pub flatten: SourceSpan,
    pub parent_key: SourceSpan,
    pub child_guard: SourceSpan,
}

/// 无公开输出。写前拒绝重复目标，按键、旧版本和授权逐项匹配，漏匹配整批回滚。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Delete {
    pub model: String,
    pub items: String,
    pub min_items: u32,
    pub max_items: u32,
    pub key: Assignment,
    pub version: Assignment,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lock: Option<Box<DeleteLock>>,
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LockMode {
    Exclusive,
}

/// 同一模块的锁声明及本次调用。候选键来自删除原项，实际归属和获锁须由执行端核实。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteLock {
    pub id: String,
    pub name: String,
    pub slot: String,
    pub mode: LockMode,
    pub key_name: String,
    /// 锁定义引用的父模型主键。
    pub key: FieldRef,
    /// 请求行复用的原表外键。指向同一父模型的不同外键有各自的身份。
    pub foreign_key: FieldRef,
    pub input: String,
    pub declaration_span: SourceSpan,
    pub call_span: SourceSpan,
    pub items_span: SourceSpan,
    pub input_span: SourceSpan,
    pub locked_span: SourceSpan,
}

/// 已选根操作内可能执行的一处写入。保留原声明，便于核对实际列、分支和锁。
#[derive(Clone, Copy, Debug)]
pub enum ModelWrite<'a> {
    CreateParent(&'a Insert),
    CreateChild(&'a Insert),
    Update(&'a Command),
    Variant(&'a VariantBranch),
    Delete(&'a Delete),
    CollectionDelete(&'a crate::CollectionSave),
    CollectionInsert(&'a crate::CollectionSave),
}

impl ModelWrite<'_> {
    fn model_name(&self) -> &str {
        match self {
            Self::CreateParent(insert) | Self::CreateChild(insert) => &insert.model,
            Self::Update(update) => &update.model,
            Self::Variant(branch) => &branch.command.model,
            Self::Delete(delete) => &delete.model,
            Self::CollectionDelete(save) | Self::CollectionInsert(save) => {
                &save.version.field.model
            }
        }
    }
}

/// 一个原子命令的静态效果。集合边界由 root.action 声明，写点不能独立提交。
/// 创建的父子项共用总上限，互斥分支只执行一支，整组保存的两个差集共用保护。
#[derive(Debug)]
pub struct AtomicCommand<'a> {
    pub root: &'a Operation,
    pub writes: Vec<AtomicWrite<'a>>,
}

/// 原模型和实际写入终点。是否执行和实际命中哪些原项须另核。
#[derive(Debug)]
pub struct AtomicWrite<'a> {
    pub model: &'a Model,
    pub site: ModelWrite<'a>,
    pub execute: &'a SourceSpan,
}

impl Operation {
    fn write_sites(&self) -> impl Iterator<Item = ModelWrite<'_>> {
        let sites = match &self.action {
            Action::Create(create) => [
                Some(ModelWrite::CreateParent(&create.parent)),
                Some(ModelWrite::CreateChild(&create.child)),
            ],
            Action::Command(update) => [Some(ModelWrite::Update(update)), None],
            Action::VariantCommand(variant) => variant
                .branches
                .each_ref()
                .map(|branch| Some(ModelWrite::Variant(branch))),
            Action::Delete(delete) => [Some(ModelWrite::Delete(delete)), None],
            Action::CollectionSave(save) => [
                Some(ModelWrite::CollectionDelete(save)),
                Some(ModelWrite::CollectionInsert(save)),
            ],
            Action::Authentication(_)
            | Action::Query(_)
            | Action::BoundedQuery(_)
            | Action::CollectionQuery(_)
            | Action::AggregateQuery(_)
            | Action::TotalQuery(_)
            | Action::GroupedQuery(_) => [None, None],
        };
        sites.into_iter().flatten()
    }
}

impl ApiPlan {
    fn writes(&self) -> impl Iterator<Item = (&Operation, ModelWrite<'_>)> {
        self.operations
            .iter()
            .flat_map(|op| op.write_sites().map(move |site| (op, site)))
    }

    /// 仅用于已校验的计划。按提供方应用与已选根身份取回完整命令，
    /// 不授予后台领取、分段、重试或执行资格。查询和认证没有此类命令效果。
    pub fn atomic_command(
        &self,
        application_id: &str,
        operation_id: &str,
    ) -> Option<AtomicCommand<'_>> {
        if self.assembly.application.id != application_id {
            return None;
        }
        let root = self.operations.iter().find(|op| op.id == operation_id)?;
        let provider = root.provider_id();
        let mut writes = Vec::new();
        for site in root.write_sites() {
            let model = self
                .models
                .iter()
                .find(|m| m.module_id == provider && m.name == site.model_name())?;
            let execute = match site {
                ModelWrite::CreateParent(insert) | ModelWrite::CreateChild(insert) => {
                    &insert.execute
                }
                ModelWrite::Variant(branch) => &branch.execute,
                ModelWrite::CollectionDelete(save) => &save.delete.execute,
                ModelWrite::CollectionInsert(_) | ModelWrite::Update(_) | ModelWrite::Delete(_) => {
                    &root.execute
                }
            };
            writes.push(AtomicWrite {
                model,
                site,
                execute,
            });
        }
        (!writes.is_empty()).then_some(AtomicCommand { root, writes })
    }

    /// 在已校验的计划中按提供方和模型永久身份查找写入口，无需先声明锁。
    /// 未找到模型返回 None。空迭代只表示本次装配没有选中该模型的写入口。
    pub fn model_writes(
        &self,
        provider_id: &str,
        model_id: &str,
    ) -> Option<impl Iterator<Item = (&Operation, ModelWrite<'_>)>> {
        let model = self.model_by_id(provider_id, model_id)?;
        Some(self.writes().filter(move |(op, site)| {
            op.provider_id() == model.module_id && site.model_name() == model.name
        }))
    }

    /// 先按实际提供方收齐保护范围，再核对所有已选写点，包括只选整组保存的情况。
    pub fn delete_lock_conflict(&self) -> Option<(&Operation, &Operation)> {
        let mut protected = HashMap::new();
        for op in &self.operations {
            if let Some((model, lock, foreign)) = op.collection_protection() {
                protected
                    .entry((op.provider_id(), model))
                    .or_insert((op, lock, foreign));
            }
        }
        if protected.is_empty() {
            return None;
        }
        for (op, site) in self.writes() {
            let model = site.model_name();
            let Some(&(owner, lock, foreign)) = protected.get(&(op.provider_id(), model)) else {
                continue;
            };
            if op.collection_protection() == Some((model, lock, foreign)) {
                continue;
            }
            return Some((op, owner));
        }
        None
    }
}

impl Operation {
    /// 已核实的子模型、锁身份与范围外键。两种写入均须先验证外键指向锁主键。
    fn collection_protection(&self) -> Option<(&str, &str, &str)> {
        match &self.action {
            Action::Delete(delete) => {
                let lock = delete.lock.as_ref()?;
                Some((&delete.model, &lock.id, &lock.foreign_key.field))
            }
            Action::CollectionSave(save) => {
                let foreign = &save.version.field;
                Some((&foreign.model, &save.lock.id, &foreign.field))
            }
            _ => None,
        }
    }

    /// 锁只能随原输入传给一跳同步删除。根调用和提供方函数分别按各自源码顺序核对。
    pub fn invalid_lock_span(&self) -> Option<&SourceSpan> {
        let Action::Delete(delete) = &self.action else {
            return self
                .service_calls
                .iter()
                .find_map(|call| call.lock.as_ref().map(|l| &l.argument));
        };
        let site = match self.service_calls.as_slice() {
            [] => return delete.invalid_lock_span(&self.span, &self.execute),
            [site] => site,
            [_, extra, ..] => return Some(&extra.call),
        };
        let (Some(lock), Some(proof)) = (&delete.lock, &site.lock) else {
            return Some(&site.call);
        };
        if site.service_id.is_none()
            || site.module_id == self.module_id
            || self.span.file == site.declaration.file
        {
            return Some(&site.declaration);
        }
        if proof.lock_id != lock.id {
            return Some(&proof.type_span);
        }
        if proof.slot != lock.slot {
            return Some(&proof.argument);
        }
        if let Some(span) =
            invalid_sequence([&self.span, &lock.call_span, &lock.locked_span, &site.call])
                .or_else(|| invalid_sequence([&site.argument, &proof.argument]))
                .or_else(|| {
                    invalid_sequence([
                        &site.declaration,
                        &site.parameter,
                        &proof.parameter,
                        &proof.type_span,
                        &delete.span,
                    ])
                })
        {
            return Some(span);
        }
        if site.argument.file != site.call.file
            || site.argument.start <= site.call.start
            || proof.argument.end >= site.call.end
        {
            return Some(&site.call);
        }
        if lock.declaration_span.file == self.span.file
            || lock.foreign_key.span.file == self.span.file
        {
            return Some(&site.call);
        }
        delete.invalid_sites(lock, &site.declaration, &self.execute)
    }
}

impl Delete {
    /// 直接删除的锁和写入都在同一个根操作内。
    pub fn invalid_lock_span<'a>(
        &'a self,
        declaration: &'a SourceSpan,
        execute: &'a SourceSpan,
    ) -> Option<&'a SourceSpan> {
        let lock = self.lock.as_deref()?;
        invalid_sequence([declaration, &lock.call_span, &lock.locked_span, &self.span])
            .or_else(|| self.invalid_sites(lock, declaration, execute))
    }

    fn invalid_sites<'a>(
        &'a self,
        lock: &'a DeleteLock,
        declaration: &'a SourceSpan,
        execute: &'a SourceSpan,
    ) -> Option<&'a SourceSpan> {
        let call = &lock.call_span;
        let mut guards = [&self.key.span, &self.version.span];
        guards.sort_by_key(|span| span.start);
        let sites = [&self.span, guards[0], guards[1], execute];
        if let Some(span) = invalid_sequence(sites)
            .or_else(|| invalid_input_span(&self.key))
            .or_else(|| invalid_input_span(&self.version))
            .or_else(|| invalid_sequence([&lock.items_span, &lock.input_span]))
            .or_else(|| invalid_sequence([&lock.declaration_span, &lock.key.span]))
        {
            return Some(span);
        }
        if lock.items_span.file != call.file
            || lock.items_span.start <= call.start
            || lock.input_span.end >= call.end
        {
            return Some(call);
        }
        if lock.declaration_span.file.rsplit('/').next() != Some("locks.ts")
            || lock.declaration_span.file == declaration.file
                && lock.declaration_span.start < execute.end
                && declaration.start < lock.key.span.end
        {
            return Some(&lock.declaration_span);
        }
        let source = &lock.foreign_key.span;
        if source.file.is_empty()
            || source.start >= source.end
            || source.file == declaration.file
                && source.start < execute.end
                && declaration.start < source.end
            || source.file == lock.key.span.file
                && source.start < lock.key.span.end
                && lock.declaration_span.start < source.end
        {
            return Some(source);
        }
        None
    }
}
