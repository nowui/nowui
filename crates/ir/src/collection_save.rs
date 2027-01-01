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
