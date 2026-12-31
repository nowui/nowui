use nowui_ir::SourceSpan;
use serde::{Deserialize, Serialize};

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
            suggestion: suggestion.into(),
            related: vec![],
            point: None,
        }
    }

    pub(crate) fn suggest(mut self: Box<Self>, suggestion: &str) -> Box<Self> {
        self.suggestion = suggestion.into();
        self
    }
}

pub(crate) fn error(span: &SourceSpan, message: impl Into<String>) -> Box<Diagnostic> {
    let mut diagnostic = Diagnostic::new(
        "NUI2001",
        message,
        "对照标记位置的合同声明与实际用途修改，再重新编译。",
    );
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

    pub(crate) fn invalid_plan(mut diagnostic: Diagnostic) -> Self {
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
