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
    /// 仅根查询读取唯一一行且要求命中时声明。实际失败由执行记录证明。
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
    /// 只核对本操作的声明与分支位置。键的身份、实际授权和命中行数各自独立核验。
    pub fn valid_on_missing(
        &self,
        declaration: &SourceSpan,
        execute: &SourceSpan,
        calls: &[ServiceCall],
    ) -> bool {
        let Some(missing) = &self.on_missing else {
            return true;
        };
        let response = &missing.response_span;
        let condition = match &self.bound {
            ReadBound::One { key } => {
                if !contains(&key.span, &key.input_span) || key.span.start == key.input_span.start {
                    return false;
                }
                &key.span
            }
            ReadBound::UniqueOne {
                keys,
                group_span,
                where_span,
                ..
            } => {
                if self.bound.check_unique_spans(declaration, execute).is_err()
                    || overlaps(response, group_span)
                    || keys.iter().any(|key| overlaps(response, &key.source_span))
                {
                    return false;
                }
                where_span
            }
            _ => return false,
        };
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
            condition,
            execute,
            &missing.test_span,
            &missing.fail_span,
            &self.result_span,
        ];
        !declaration.file.is_empty()
            && sites
                .iter()
                .all(|s| s.file == declaration.file && s.start < s.end)
            && sites.windows(2).all(|pair| pair[0].end <= pair[1].start)
    }
}

/// 原列与必填请求字段的严格等值。整组读取中的两次比较共用同一请求声明。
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

pub(super) fn contains(outer: &SourceSpan, inner: &SourceSpan) -> bool {
    outer.file == inner.file
        && outer.start <= inner.start
        && inner.start < inner.end
        && inner.end <= outer.end
}

pub(super) fn overlaps(left: &SourceSpan, right: &SourceSpan) -> bool {
    left.file == right.file && left.start < right.end && right.start < left.end
}

impl ReadBound {
    /// 键按模型声明排列，比较可以换序。源码中每个等值和判空都必须属于本次 where。
    pub fn check_unique_spans(
        &self,
        declaration: &SourceSpan,
        execute: &SourceSpan,
    ) -> Result<(), (&SourceSpan, &'static str)> {
        let (keys, predicate, group, condition) = match self {
            Self::UniqueOne {
                keys,
                predicate,
                group_span,
                where_span,
            } => (keys, predicate.as_ref(), group_span, where_span),
            Self::UniqueSet {
                keys,
                items_span,
                group_span,
                where_span,
                ..
            } => {
                if !contains(where_span, items_span)
                    || where_span.start != items_span.start
                    || keys
                        .iter()
                        .any(|k| k.span.start <= items_span.end || k.span.end >= where_span.end)
                {
                    return Err((items_span, "复合键数组与同项等值须属于同一次 some 调用"));
                }
                (keys, None, group_span, where_span)
            }
            _ => return Ok(()),
        };
        if !(1..=32).contains(&keys.len())
            || declaration.file.is_empty()
            || declaration.file != condition.file
            || execute.file != condition.file
            || declaration.end > condition.start
            || condition.end > execute.start
        {
            return Err((condition, "唯一键条件须属于本次读取"));
        }
        let valid_source = |span: &SourceSpan| {
            !span.file.is_empty()
                && span.start < span.end
                && (span.file != declaration.file || span.end <= declaration.start)
        };
        if !valid_source(group) {
            return Err((group, "唯一组声明位置与本次读取不符"));
        }
        for (index, key) in keys.iter().enumerate() {
            if !contains(condition, &key.span)
                || !contains(&key.span, &key.field_span)
                || !contains(&key.span, &key.input_span)
                || key.field_span.start != key.span.start
                || key.input_span.end != key.span.end
                || key.field_span.end >= key.input_span.start
                || !valid_source(&key.source_span)
                || overlaps(group, &key.source_span)
            {
                return Err((&key.span, "唯一键等值与输入来源位置不符"));
            }
            for previous in &keys[..index] {
                if overlaps(&previous.span, &key.span) {
                    return Err((&key.span, "不同唯一键等值的源码范围不能重叠"));
                }
                if overlaps(&previous.source_span, &key.source_span) {
                    return Err((&key.source_span, "不同请求字段的声明来源不能重叠"));
                }
            }
        }
        if let Some(KeyPredicate::IsNull {
            span, field_span, ..
        }) = predicate
        {
            if !contains(condition, span)
                || !contains(span, field_span)
                || field_span.start != span.start
                || field_span.end >= span.end
            {
                return Err((span, "条件唯一的空值比较位置不符"));
            }
            if keys.iter().any(|key| overlaps(&key.span, span)) {
                return Err((span, "空值比较与唯一键等值的源码范围不能重叠"));
            }
        }
        if matches!(self, Self::UniqueOne { .. }) {
            // one 的 whereSpan 恰好覆盖全部比较，不包含 where 调用或前后的其他表达式。
            let mut terms = keys
                .iter()
                .map(|key| &key.span)
                .chain(predicate.map(|KeyPredicate::IsNull { span, .. }| span));
            if !terms.clone().any(|s| s.start == condition.start)
                || !terms.any(|s| s.end == condition.end)
            {
                return Err((condition, "唯一键条件须完整覆盖本次比较"));
            }
        }
        Ok(())
    }
}
