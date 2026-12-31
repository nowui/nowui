//! 写入计划按原项绑定输入。根操作持有授权和事务，分支没有独立入口。
use super::{Assignment, Command, FieldRef, InputConstraint, Recovery, SourceSpan};
use serde::{Deserialize, Serialize};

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
    /// 结果数组字段名。按原父项交付各自主键，禁止依赖数据库返回行序。
    pub result: String,
    /// 声明的恢复要求，实际恢复能力另行核验。
    pub recovery: Recovery,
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
    pub result: SourceSpan,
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
    pub span: SourceSpan,
}
