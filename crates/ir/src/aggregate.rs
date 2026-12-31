//! 在同一授权范围内筛选、分组、排序并限制返回的组数。
use super::{Aggregate, Condition, Direction, FieldRef, SourceSpan};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AggregateQuery {
    pub model: String,
    pub conditions: Vec<Condition>,
    pub where_span: SourceSpan,
    /// 按非空外键分组。计数和普通整数的合计均为非空 Int64。
    pub aggregate: Aggregate,
    pub key_name: String,
    pub key_span: SourceSpan,
    pub count_span: SourceSpan,
    /// 按投影声明顺序保留每次极值运算。同一列的最小值和最大值各占一项。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extrema: Vec<Extremum>,
    /// 先按同一合计降序，再按同一分组键升序。
    pub order_by: [AggregateOrderBy; 2],
    pub limit: u32,
    pub limit_span: SourceSpan,
    pub result: String,
    pub result_span: SourceSpan,
    pub result_max_items: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Extremum {
    pub kind: ExtremumKind,
    pub name: String,
    /// 原列决定结果的值域和可空性。field.span 指向引用的字段名。
    pub field: FieldRef,
    /// 响应中的整个属性声明。
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtremumKind {
    Min,
    Max,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AggregateOrderBy {
    pub kind: AggregateOrderKind,
    pub direction: Direction,
    pub span: SourceSpan,
}

/// 只引用本次投影中的合计或键，不把聚合别名当作原表的列。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AggregateOrderKind {
    Sum,
    Key,
}
