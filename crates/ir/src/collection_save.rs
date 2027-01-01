//! 单个父键下的整组保存。两个差集共用一次保护，实际写入与集合版本由执行端核实。
use crate::{Assignment, FieldRef, LockMode, OrderBy, Projection, SourceSpan, UniqueMatch};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionSave {
    pub version_input: SaveInput,
    pub items: SaveInput,
    pub clear: SaveInput,
    pub target: Projection,
    /// 原组和目标组各自的上限。两边都允许空组。
    pub max_items: u32,
    pub lock: CollectionLock,
    pub wanted: SourceSpan,
    pub invalid: SaveError,
    pub key: Projection,
    pub version: Projection,
    pub parent: UniqueMatch,
    pub one: SourceSpan,
    pub stale: SaveError,
    pub current_key: Projection,
    pub current_version: Projection,
    pub member: Projection,
    pub filter: UniqueMatch,
    pub order_by: OrderBy,
    pub group_span: SourceSpan,
    pub list: SourceSpan,
    /// 与 wanted 一样，均指 const 右侧的完整表达式。
    pub existing: SourceSpan,
    pub remove: SourceSpan,
    pub add: SourceSpan,
    pub unchanged: SaveError,
    pub delete: SaveDelete,
    pub insert: SaveInsert,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveInput {
    pub name: String,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionLock {
    pub id: String,
    pub name: String,
    pub slot: String,
    pub mode: LockMode,
    pub key_name: String,
    pub key: FieldRef,
    pub declaration_span: SourceSpan,
    pub call_span: SourceSpan,
    pub input_span: SourceSpan,
    pub locked_span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveError {
    pub code: String,
    pub declaration_span: SourceSpan,
    pub test_span: SourceSpan,
    pub fail_span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveDelete {
    pub test_span: SourceSpan,
    /// db.delete 的差集实参，行键与旧版本来自本次原组读取。
    pub span: SourceSpan,
    pub key: Assignment,
    pub version: Assignment,
    pub execute: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveInsert {
    pub test_span: SourceSpan,
    /// db.insert 的差集实参。终点沿用根操作的 execute。
    pub span: SourceSpan,
    pub source: Assignment,
    pub target: Assignment,
}

use crate::{
    Action, ApiPlan, FieldKind, Operation, Relation, bounded::contains, valid_declared_error,
    writes::invalid_sequence,
};
type Error<'a> = (&'a SourceSpan, &'static str);

impl ApiPlan {
    /// 编译、重读和装载共用。只核静态结构，不推断已获锁、完整资格或数据库中实际版本。
    pub fn collection_save_relation<'a>(
        &'a self,
        op: &'a Operation,
    ) -> Result<Relation<'a>, Error<'a>> {
        let Action::CollectionSave(s) = &op.action else {
            return Err((&op.span, "需要整组保存操作"));
        };
        let relation = self.check_collection_source(op)?;
        let lock = &s.lock;
        if lock.key.model != relation.parent.name
            || lock.key.field != relation.key.name
            || lock.key.via.is_some()
            || !crate::uuid_v4(&lock.id)
            || lock.id.bytes().any(|b| b.is_ascii_uppercase())
        {
            return Err((&lock.key.span, "整组保存须按父主键声明参数锁"));
        }
        let child = relation.child;
        for (p, kind) in [
            (&s.current_key, FieldKind::PrimaryKey),
            (&s.current_version, FieldKind::Version),
        ] {
            if p.field.model != child.name
                || p.field.via.is_some()
                || !child
                    .fields
                    .iter()
                    .any(|f| f.name == p.field.field && f.kind == kind && !f.nullable)
            {
                return Err((&p.field.span, "原组必须直接投影本表主键与行版本"));
            }
        }
        if s.target.field.model != child.name
            || s.target.field.via.is_some()
            || s.target.field.field != s.member.field.field
        {
            return Err((&s.target.field.span, "目标项须来自原组的同一成员外键"));
        }
        if child.fields.iter().any(|f| {
            !f.kind.is_system()
                && f.kind != FieldKind::PrimaryKey
                && f.id != relation.foreign.id
                && f.name != s.member.field.field
        }) {
            return Err((&child.span, "整组保存只支持由主键和两个外键组成的关系模型"));
        }
        for (mapping, field, input) in [
            (
                &s.delete.key,
                &s.current_key.field.field,
                &s.current_key.name,
            ),
            (
                &s.delete.version,
                &s.current_version.field.field,
                &s.current_version.name,
            ),
            (&s.insert.source, &relation.foreign.name, &s.parent.input),
            (&s.insert.target, &s.member.field.field, &s.target.name),
        ] {
            if mapping.field != *field
                || mapping.input != *input
                || mapping.input_constraint.is_some()
                || !contains(&mapping.span, &mapping.input_span)
                || mapping.input_span.start <= mapping.span.start
                || mapping.span.end != mapping.input_span.end
            {
                return Err((
                    &mapping.span,
                    "删除须匹配原组主键和旧版本，新增须直接映射本次父键和目标项",
                ));
            }
        }
        s.check_contract()?;
        s.check_sites(op)?;
        Ok(relation)
    }
}

impl CollectionSave {
    fn check_contract(&self) -> Result<(), Error<'_>> {
        if self.parent.input != self.filter.input
            || self.parent.source_span != self.filter.source_span
        {
            return Err((&self.filter.input_span, "读取范围必须来自同一父键输入"));
        }
        if !(1..=100).contains(&self.max_items) {
            return Err((&self.items.span, "原组和目标组的各自容量须在 1 至 100 之间"));
        }
        let names = |site, fields: &[&str]| {
            for (i, name) in fields.iter().enumerate() {
                if name.is_empty()
                    || name.len() > 63
                    || name.contains('\0')
                    || *name == "__proto__"
                    || fields[..i].contains(name)
                {
                    return Err((site, "整组保存的名称须有效且同层不重复"));
                }
            }
            Ok(())
        };
        names(
            &self.parent.source_span,
            &[
                &self.parent.input,
                &self.version_input.name,
                &self.items.name,
                &self.clear.name,
            ],
        )?;
        names(&self.key.span, &[&self.key.name, &self.version.name])?;
        names(
            &self.member.span,
            &[
                &self.current_key.name,
                &self.current_version.name,
                &self.member.name,
            ],
        )?;
        names(&self.target.span, &[&self.target.name])?;
        for name in [&self.lock.name, &self.lock.slot, &self.lock.key_name] {
            names(&self.lock.call_span, &[name])?;
        }
        let mut seen = std::collections::HashSet::new();
        for err in [&self.invalid, &self.stale, &self.unchanged] {
            if !valid_declared_error(&err.code) || !seen.insert(&err.code) {
                return Err((&err.declaration_span, "整组保存须声明三个不同的有效错误码"));
            }
        }
        Ok(())
    }

    fn check_sites<'a>(&'a self, op: &'a Operation) -> Result<(), Error<'a>> {
        if let Some(site) = invalid_sequence([
            &self.current_key.span,
            &self.current_version.span,
            &self.member.span,
        ]) {
            return Err((site, "同一原组行须依次声明主键、旧版本和成员键"));
        }
        let lock = &self.lock;
        if let Some(site) = invalid_sequence([
            &op.span,
            &self.invalid.declaration_span,
            &self.stale.declaration_span,
            &self.unchanged.declaration_span,
            &lock.call_span,
            &lock.locked_span,
            &self.wanted,
            &self.invalid.test_span,
            &self.invalid.fail_span,
            &self.parent.span,
            &self.one,
            &self.stale.test_span,
            &self.stale.fail_span,
            &self.filter.span,
            &self.order_by.span,
            &self.order_by.field.span,
            &self.list,
            &self.existing,
            &self.remove,
            &self.add,
            &self.unchanged.test_span,
            &self.unchanged.fail_span,
            &self.delete.test_span,
            &self.delete.span,
            &self.delete.key.span,
            &self.delete.version.span,
            &self.delete.execute,
            &self.insert.test_span,
            &self.insert.span,
            &self.insert.source.span,
            &self.insert.target.span,
            &op.execute,
        ]) {
            return Err((site, "整组保存的锁、核对、差集与写入位置不符合根操作顺序"));
        }
        if !contains(&lock.call_span, &lock.input_span)
            || lock.call_span.start >= lock.input_span.start
            || lock.input_span.end >= lock.call_span.end
            || invalid_sequence([&lock.declaration_span, &lock.key.span]).is_some()
        {
            return Err((&lock.input_span, "锁键须来自本次锁调用中的父键输入"));
        }
        for p in [&self.current_key, &self.current_version, &self.target] {
            if !contains(&p.span, &p.field.span)
                || p.span.start >= p.field.span.start
                || p.field.span.end != p.span.end
            {
                return Err((&p.field.span, "整组保存的投影与原列位置不一致"));
            }
        }
        let declarations = [
            &self.parent.source_span,
            &self.version_input.span,
            &self.items.span,
            &self.clear.span,
            &self.target.span,
            &self.key.span,
            &self.version.span,
            &self.current_key.span,
            &self.current_version.span,
            &self.member.span,
            &self.group_span,
            &lock.declaration_span,
            &lock.key.span,
        ];
        crate::collection::check_declarations(op, &declarations)
    }
}

impl ApiPlan {
    /// 分别验证完各操作的关系后，按真实范围匹配同一装配的读写。
    /// 外键和父主键的永久身份各自已确定所属模型。单独读取不要求同时部署保存。
    pub fn collection_capacity_conflict(&self) -> Option<(&Operation, &Operation)> {
        let mut scopes = std::collections::BTreeMap::new();
        for op in &self.operations {
            let (parent, foreign, capacity, reading) = match &op.action {
                Action::CollectionQuery(q) => (&q.parent, &q.filter, q.max_items, true),
                Action::CollectionSave(s) => (&s.parent, &s.filter, s.max_items, false),
                _ => continue,
            };
            let key = (op.provider_id(), &parent.field_id, &foreign.field_id);
            let (reads, saves) = scopes
                .entry(key)
                .or_insert_with(|| (Vec::new(), Vec::new()));
            if reading {
                reads.push((op, capacity));
            } else {
                saves.push((op, capacity));
            }
        }
        for (reads, saves) in scopes.values() {
            let (Some(&(read, read_limit)), Some(&(save, save_limit))) =
                (reads.first(), saves.first())
            else {
                continue;
            };
            if let Some(&(other, _)) = reads.iter().find(|(_, n)| *n != save_limit) {
                return Some((other, save));
            }
            if let Some(&(other, _)) = saves.iter().find(|(_, n)| *n != read_limit) {
                return Some((read, other));
            }
        }
        None
    }
}
