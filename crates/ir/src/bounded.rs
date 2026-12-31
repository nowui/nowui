//! 单模型的有界读取。先授权和筛选，再按声明排序和取值，不计算总数。
use super::{Assignment, OrderBy, Projection, SourceSpan};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoundedQuery {
    pub model: String,
    pub projection: Vec<Projection>,
    pub order_by: Vec<OrderBy>,
    pub bound: ReadBound,
    /// 响应中接收单行或列表的字段名。
    pub result: String,
    pub result_span: SourceSpan,
    /// 数组合同的容量。单行响应为 None。
    pub result_max_items: Option<u32>,
}

/// key.field 为当前模型的完整主键，key.input 指向必填请求字段。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ReadBound {
    /// 主键等值。未命中返回 null，多行必须报错。
    One { key: Assignment },
    /// 有限主键集合。空集匹配零行，重复输入不得复制结果。
    KeySet {
        key: Assignment,
        min_items: u32,
        max_items: u32,
    },
    /// 对稳定排序后的全局列表取前几项。即使 limit 为 1 也不推断唯一。
    Limit { limit: u32, span: SourceSpan },
}
