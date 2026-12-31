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

impl AggregateQuery {
    /// 每个极值属性须按声明顺序独占一段源码，原列引用位于属性内部。
    pub fn invalid_extremum_span(&self) -> Option<&SourceSpan> {
        let base = [&self.key_span, &self.count_span, &self.aggregate.sum.span];
        let mut end = 0;
        for item in &self.extrema {
            let span = &item.span;
            let field = &item.field.span;
            if span.file.is_empty()
                || span.file != field.file
                || span.start < end
                || span.start >= field.start
                || field.start >= field.end
                || field.end >= span.end
                || base.iter().any(|other| {
                    other.file != span.file || other.start < span.end && span.start < other.end
                })
            {
                return Some(span);
            }
            end = span.end;
        }
        None
    }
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
