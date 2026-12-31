//! 单模型的有界读取。先授权和筛选，再按声明排序和取值，不计算总数。
use super::{Assignment, KeyPredicate, OrderBy, Projection, ServiceCall, SourceSpan};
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
    /// 仅根查询按主键读取且要求命中时声明。实际失败由执行记录证明。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_missing: Option<Box<OnMissing>>,
}

/// 空结果的唯一失败路径。成功分支仍返回 result_span 处的原始绑定。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OnMissing {
    pub code: String,
    /// 根操作 errors 中的字符串字面量。
    pub declaration_span: SourceSpan,
    /// Response 中非空对象的字段声明，可位于独立文件。
    pub response_span: SourceSpan,
    /// 接收 one() 结果的 const 标识符。
    pub binding_span: SourceSpan,
    /// 对该绑定的严格判空表达式。
    pub test_span: SourceSpan,
    /// 终止执行的 api.fail 调用。
    pub fail_span: SourceSpan,
}

impl BoundedQuery {
    /// 只核对本操作的声明与分支位置。主键身份、实际授权和命中行数各自独立核验。
    pub fn valid_on_missing(
        &self,
        declaration: &SourceSpan,
        execute: &SourceSpan,
        calls: &[ServiceCall],
    ) -> bool {
        let Some(missing) = &self.on_missing else {
            return true;
        };
        let ReadBound::One { key } = &self.bound else {
            return false;
        };
        let response = &missing.response_span;
        if !calls.is_empty()
            || !self.order_by.is_empty()
            || self.result_max_items.is_some()
            || !super::valid_declared_error(&missing.code)
            || response.file.is_empty()
            || response.start >= response.end
            || response.file == declaration.file && response.end > declaration.start
        {
            return false;
        }
        let sites = [
            declaration,
            &missing.declaration_span,
            &missing.binding_span,
            &key.span,
            execute,
            &missing.test_span,
            &missing.fail_span,
            &self.result_span,
        ];
        let input = &key.input_span;
        !declaration.file.is_empty()
            && sites
                .iter()
                .all(|s| s.file == declaration.file && s.start < s.end)
            && sites.windows(2).all(|pair| pair[0].end <= pair[1].start)
            && input.file == key.span.file
            && key.span.start < input.start
            && input.start < input.end
            && input.end <= key.span.end
    }
}

/// 本模型唯一键成员与必填请求字段的严格等值。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UniqueMatch {
    pub field_id: String,
    pub input: String,
    pub span: SourceSpan,
    pub field_span: SourceSpan,
    pub input_span: SourceSpan,
    /// 请求声明引用的模型字段名。
    pub source_span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ReadBound {
    /// 主键等值。未命中按 on_missing 处理，否则返回 null。多行必须报错。
    One { key: Assignment },
    /// 按唯一组声明的键序核对完整等值，条件唯一还须核对查询中的谓词。
    UniqueOne {
        keys: Vec<UniqueMatch>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        predicate: Option<KeyPredicate>,
        group_span: SourceSpan,
        where_span: SourceSpan,
    },
    /// 有限主键集合。空集匹配零行，重复输入不得复制结果。
    KeySet {
        key: Assignment,
        min_items: u32,
        max_items: u32,
    },
    /// 每个数组项独立匹配一组完整的无条件唯一键。重复元组不扩行。
    UniqueSet {
        items: String,
        /// 指向查询中访问请求数组的表达式。
        items_span: SourceSpan,
        min_items: u32,
        max_items: u32,
        /// 按声明键序排列，input 和 input_span 指向同一项内的字段。
        keys: Vec<UniqueMatch>,
        group_span: SourceSpan,
        /// 覆盖整个 some 调用。
        where_span: SourceSpan,
    },
    /// 对稳定排序后的全局列表取前几项。即使 limit 为 1 也不推断唯一。
    Limit { limit: u32, span: SourceSpan },
}
