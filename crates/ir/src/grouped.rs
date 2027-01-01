//! 按页内父键执行的分组读取。入选、统计、预览共用同一个受限子项集合与读取快照。
use super::{FieldRef, OrderBy, Page, Projection, SourceSpan};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupedQuery {
    pub model: String,
    pub key: FieldRef,
    pub projection: Vec<Projection>,
    pub order_by: Vec<OrderBy>,
    pub page: Page,
    pub child_model: String,
    /// 子模型外键，目标为父模型主键。
    pub foreign_key: FieldRef,
    /// 条件取交集，必须由同一条有权读取的子项满足。
    pub conditions: Vec<Condition>,
    pub aggregate: Aggregate,
    pub preview: Preview,
    /// 分组结果无法按键对齐时返回的声明错误。
    pub missing_error: String,
    pub sites: GroupSites,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Condition {
    pub field: FieldRef,
    pub comparison: Comparison,
    pub value: PredicateValue,
    pub span: SourceSpan,
}

/// 仅核同一次具名谓词的返回表达式。函数可跨文件声明，也可被多个条件组重复使用。
pub fn invalid_predicate_span(conditions: &[Condition]) -> Option<&SourceSpan> {
    let first = &conditions.first()?.span;
    let mut end = 0;
    for term in conditions {
        let site = &term.span;
        let column = &term.field.span;
        // 直接返回非空布尔列时，整项就是原列。显式比较还应有运算符和右值。
        let bare =
            term.comparison == Comparison::Equal && term.value == PredicateValue::Boolean(true);
        if site.file.is_empty()
            || site.file != first.file
            || site.start < end
            || !crate::bounded::contains(site, column)
            || column.start != site.start
            || (!bare && column.end == site.end)
        {
            return Some(site);
        }
        end = site.end;
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Comparison {
    Equal,
    GreaterThan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PredicateValue {
    Boolean(bool),
    Integer(i64),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Aggregate {
    pub key: FieldRef,
    pub count_name: String,
    pub sum_name: String,
    pub sum: FieldRef,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Preview {
    pub key: FieldRef,
    pub projection: Vec<Projection>,
    pub order_by: Vec<OrderBy>,
    pub limit: u32,
    pub items_name: String,
    pub has_more_name: String,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupSites {
    pub exists: SourceSpan,
    pub collect_keys: SourceSpan,
    pub in_page: SourceSpan,
    pub aggregate_where: SourceSpan,
    pub preview_where: SourceSpan,
    pub index: SourceSpan,
    pub lookup_total: SourceSpan,
    pub lookup_preview: SourceSpan,
    pub fail: SourceSpan,
    pub result: SourceSpan,
}
