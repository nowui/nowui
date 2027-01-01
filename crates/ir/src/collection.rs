//! 一次读取一个父键下的完整集合。范围授权、同一快照和权威集合版本由执行端核实。
use crate::{OnMissing, OrderBy, Projection, SourceSpan, UniqueMatch};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionQuery {
    /// 非空父对象的公开名称与返回值位置。对象声明在 on_missing.response_span。
    pub scope: String,
    pub scope_span: SourceSpan,
    pub key: Projection,
    /// field 引用指定集合范围的子表外键。交付的是独立集合版本，不能用父行版本代替。
    pub version: Projection,
    pub parent: UniqueMatch,
    pub one: SourceSpan,
    pub on_missing: OnMissing,
    /// 成员数组的公开名称、声明、局部绑定与返回值位置。操作终点为 list。
    pub items: String,
    pub items_span: SourceSpan,
    pub items_binding_span: SourceSpan,
    pub result_span: SourceSpan,
    pub member: Projection,
    pub filter: UniqueMatch,
    pub order_by: OrderBy,
    /// 精确覆盖范围外键、成员外键的有序无条件唯一组。
    pub group_span: SourceSpan,
    /// 完整交付上限。超过上限必须失败，不得截断。
    pub max_items: u32,
}
