mod plan;
pub(crate) use plan::{files as source_files, imported};

use nowui_ir::{ApiPlan, SourceSpan};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;

/// 反序列化失败时尚不能按计划判断保护用途。只交付位置和固定的结构错误。
pub fn json_error(document: &str, error: serde_json::Error) -> String {
    let position = format!(
        "{document}无效，第 {} 行第 {} 列",
        error.line(),
        error.column()
    );
    if !error.is_data() {
        return format!("{position}，请检查 JSON 语法和完整性");
    }
    // 缺失字段由声明类型提供。未知字段、枚举值和类型错误原文均可能来自输入。
    let message = error.to_string();
    if let Some((name, _)) = message
        .strip_prefix("missing field `")
        .and_then(|s| s.split_once('`'))
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return format!("{position}，缺少必填项（missing field `{name}`）");
    }
    if let Some(kind) = message.strip_prefix("invalid type: ")
        && let Some(kind) = kind.split_ascii_whitespace().next()
        && matches!(
            kind,
            "boolean" | "integer" | "string" | "map" | "sequence" | "null"
        )
    {
        return format!("{position}，此处不接受 {kind} 类型");
    }
    format!("{position}，请核对同版字段、类型及允许的取值")
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Source,
    Configuration,
    Tool,
}

#[derive(Debug, Deserialize)]
pub struct Point {
    pub line: u32,
    pub column: u32,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Diagnostic {
    pub code: String,
    pub severity: String,
    pub span: Option<SourceSpan>,
    pub message: String,
    #[serde(skip)]
    includes_detail: bool,
    pub suggestion: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub related: Vec<Diagnostic>,
    // 人读格式需要行列号。机器接口与编辑器统一使用 UTF-16 区间。
    #[serde(skip_serializing)]
    pub point: Option<Point>,
}

impl Diagnostic {
    fn new(code: &str, message: impl Into<String>, suggestion: &str) -> Self {
        Self {
            code: code.into(),
            severity: "error".into(),
            span: None,
            message: message.into(),
            includes_detail: false,
            suggestion: suggestion.into(),
            related: vec![],
            point: None,
        }
    }

    pub(crate) fn omit_details(&mut self) {
        if self.includes_detail {
            self.message = "此处的声明与实际用途不一致，已省略原始内容。".into();
        }
        for item in &mut self.related {
            item.omit_details();
        }
    }

    pub(crate) fn suggest(mut self: Box<Self>, suggestion: &str) -> Box<Self> {
        self.suggestion = suggestion.into();
        self
    }
}

pub(crate) fn error(span: &SourceSpan, message: impl Into<Cow<'static, str>>) -> Box<Diagnostic> {
    let message = message.into();
    let includes_detail = matches!(message, Cow::Owned(_));
    let mut diagnostic = Diagnostic::new(
        "NUI2001",
        message,
        "对照标记位置的合同声明与实际用途修改，再重新编译。",
    );
    diagnostic.includes_detail = includes_detail;
    diagnostic.span = Some(span.clone());
    Box::new(diagnostic)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Failure {
    pub kind: Kind,
    pub diagnostics: Vec<Diagnostic>,
    pub truncated: bool,
    pub omitted: usize,
}

impl Failure {
    fn single(kind: Kind, diagnostic: Diagnostic) -> Self {
        Self {
            kind,
            diagnostics: vec![diagnostic],
            truncated: false,
            omitted: 0,
        }
    }

    pub(crate) fn source(mut diagnostic: Diagnostic, lines: &[u32]) -> Self {
        if let Some(span) = &diagnostic.span {
            let line = lines.partition_point(|&offset| offset <= span.start);
            if line > 0 {
                diagnostic.point = Some(Point {
                    line: line as u32,
                    column: span.start - lines[line - 1] + 1,
                });
            }
        }
        Self::single(Kind::Source, diagnostic)
    }

    pub fn configuration(message: impl Into<String>) -> Self {
        Self::single(
            Kind::Configuration,
            Diagnostic::new("NUI9002", message, "核对命令参数、工程配置和相对入口路径。"),
        )
    }

    pub(crate) fn invalid_plan(plan: &ApiPlan, mut diagnostic: Diagnostic) -> Self {
        diagnostic.restrict_paths(&plan.assembly);
        if plan.requires_protection() {
            diagnostic.omit_details();
        }
        diagnostic.code = "NUI9002".into();
        Self::single(Kind::Configuration, diagnostic)
    }

    pub fn tool(message: impl Into<String>) -> Self {
        Self::single(
            Kind::Tool,
            Diagnostic::new(
                "NUI9001",
                message,
                "检查 Node 与同版 @nowui/compiler、nowui-compiler 的安装及执行权限。",
            ),
        )
    }

    pub fn print(&self) {
        for d in self
            .diagnostics
            .iter()
            .flat_map(|d| std::iter::once(d).chain(&d.related))
        {
            if let Some(span) = &d.span {
                eprint!("{}", span.file);
                if let Some(point) = &d.point {
                    eprint!(":{}:{}", point.line, point.column);
                }
                eprint!(" [{},{}) ", span.start, span.end);
            }
            eprintln!("{} {}", d.code, d.message);
            if d.severity != "message" {
                eprintln!("  建议：{}", d.suggestion);
            }
        }
        if self.truncated {
            eprintln!("另有 {} 条诊断未显示", self.omitted);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_documents_do_not_print_supplied_keys_or_values() {
        for input in [
            r#""SYNTHETIC""#,
            r#"{"SYNTHETIC":"x"}"#,
            r#"{"file":"x","start":"SYNTHETIC"}"#,
        ] {
            let error = serde_json::from_str::<SourceSpan>(input).unwrap_err();
            let summary = json_error("位置", error);
            assert!(summary.contains("第 1 行"));
            assert!(!summary.contains("SYNTHETIC"));
        }
    }

    #[test]
    fn protected_diagnostics_retain_static_reasons_and_nested_locations() {
        let span = SourceSpan {
            file: "source.ts".into(),
            start: 4,
            end: 9,
        };
        let mut root = error(&span, "声明不匹配");
        let mut detail = error(&span, format!("未知声明 {}", "SYNTHETIC"));
        detail.related.push(*error(&span, "SYNTHETIC".to_owned()));
        root.related.push(*detail);
        root.omit_details();
        assert_eq!(root.message, "声明不匹配");
        let nested = &root.related[0].related[0];
        assert_eq!(nested.span.as_ref(), Some(&span));
        assert_eq!(nested.code, "NUI2001");
        let json = serde_json::to_string(&root).unwrap();
        assert!(!json.contains("SYNTHETIC"));
        assert!(!json.contains("includes_detail"));
    }
}
