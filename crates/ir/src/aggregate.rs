//! 在同一授权范围内按组聚合或对全部入选行做总计。
use super::{Aggregate, Condition, Direction, FieldRef, SourceSpan};
use serde::{Deserialize, Serialize};

/// 无分组时始终返回一行。空输入的计数为零，合计为 null。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TotalQuery {
    pub model: String,
    pub conditions: Vec<Condition>,
    pub where_span: SourceSpan,
    pub count_name: String,
    pub count_span: SourceSpan,
    pub sum_name: String,
    /// 非空普通整数原列。sum.span 指原列，sum_span 指整个合计属性。
    pub sum: FieldRef,
    pub sum_span: SourceSpan,
    pub result: String,
    pub result_span: SourceSpan,
    pub result_min_items: u32,
    pub result_max_items: u32,
}

impl TotalQuery {
    /// 操作、投影与具名筛选函数可以分文件。各自的来源必须完整且不能互相冒用。
    pub fn invalid_span<'a>(
        &'a self,
        declaration: &'a SourceSpan,
        execute: &'a SourceSpan,
    ) -> Option<&'a SourceSpan> {
        let mut end = 0;
        for span in [declaration, &self.where_span, execute, &self.result_span] {
            if span.file.is_empty()
                || span.file != declaration.file
                || span.start < end
                || span.start >= span.end
            {
                return Some(span);
            }
            end = span.end;
        }
        let in_operation = |site: &SourceSpan| {
            site.file == declaration.file
                && site.start < self.result_span.end
                && declaration.start < site.end
        };
        let count = &self.count_span;
        let sum = &self.sum_span;
        let field = &self.sum.span;
        if count.file.is_empty() || count.start >= count.end || in_operation(count) {
            return Some(count);
        }
        if sum.file != count.file
            || in_operation(sum)
            || count.start < sum.end && sum.start < count.end
            || field.file != sum.file
            || sum.start >= field.start
            || field.start >= field.end
            || field.end >= sum.end
        {
            return Some(sum);
        }
        let mut previous: Option<&SourceSpan> = None;
        for condition in &self.conditions {
            let site = &condition.span;
            let column = &condition.field.span;
            if site.file.is_empty()
                || in_operation(site)
                || previous.is_some_and(|last| last.file != site.file || last.end > site.start)
                || [count, sum]
                    .iter()
                    .any(|s| s.file == site.file && site.start < s.end && s.start < site.end)
                || column.file != site.file
                || column.start < site.start
                || column.start >= column.end
                || column.end > site.end
            {
                return Some(site);
            }
            previous = Some(site);
        }
        None
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AggregateQuery {
    pub model: String,
    pub conditions: Vec<Condition>,
    pub where_span: SourceSpan,
    /// 按非空外键分组。计数非空，合计沿用原列的可空性。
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
