//! 生成静态根页或带一个参数的两页导航。路径只取自生成器固定部分与已核单段，不读取工程文件或运行工程脚本。
mod map;
mod navigation;
pub use map::Project;

use crate::client::CheckedPlan;
use nowui_ir::{
    SourceSpan,
    client::{Layout, Plan, Theme},
    digest_bytes,
};
use serde::Deserialize;

#[derive(Clone, Copy, Debug)]
pub enum Target {
    Browser,
    WeChat,
}

#[derive(Debug)]
pub struct File {
    pub path: String,
    pub contents: String,
    sites: Vec<map::Site>,
}

#[derive(Debug)]
pub struct Error<'a> {
    pub span: &'a SourceSpan,
    pub reason: &'static str,
}

/// palette_json 由配套工具对本次品牌色调用 deriveTheme 后直接 JSON.stringify。
/// 核对完整原件后只借用各组件的实际插槽，不在 Rust 重算调色板。
pub fn generate<'a>(
    plan: &'a CheckedPlan,
    target: Target,
    palette_json: &[u8],
) -> Result<Project, Error<'a>> {
    let (origin, route, site, content, destination) = match (plan.plan(), target) {
        (
            Plan::WebDocument {
                document,
                origin,
                destination,
                ..
            },
            Target::Browser,
        ) => (
            origin,
            &document.address,
            &document.page,
            &document.body,
            destination
                .as_ref()
                .map(|d| (d.address.as_str(), &d.page, &d.body)),
        ),
        (
            Plan::AppNavigation {
                root,
                origin,
                push_target,
                ..
            },
            Target::WeChat,
        ) => (
            origin,
            &root.route,
            &root.page,
            &root.content,
            push_target
                .as_ref()
                .map(|d| (d.route.as_str(), &d.page, &d.content)),
        ),
        (Plan::WebDocument { origin, .. } | Plan::AppNavigation { origin, .. }, _) => {
            return Err(Error {
                span: &origin.entry,
                reason: "入口与生成目标不符",
            });
        }
    };
    if route != "/" {
        return Err(Error {
            span: &site.path_span,
            reason: "静态生成仅支持根路径 /",
        });
    }
    if let Some(layout) = content.layout.as_deref() {
        let span = match layout {
            Layout::Row(c) | Layout::Column(c) | Layout::Expanded(c) => &c.tag_span,
            Layout::Text(t) => &t.tag_span,
        };
        return Err(Error {
            span,
            reason: "静态生成暂不支持布局容器",
        });
    }
    let button = content
        .button
        .as_deref()
        .zip(destination)
        .map(|(b, (path, site, body))| navigation::Action::from_button(b, path, site, body))
        .transpose()?;
    if button.is_none() && (content.texts.is_empty() || content.reference.is_some()) {
        return Err(Error {
            span: &content.tag_span,
            reason: "静态根页仅支持直接文本",
        });
    }
    if let Some(text) = content.texts.iter().find(|t| t.value.contains('\0')) {
        return Err(Error {
            span: &text.value_span,
            reason: "静态页不能保留空字符",
        });
    }
    let theme = &origin.theme;
    let css = stylesheet(theme, palette_json, target, button.is_some()).ok_or(Error {
        span: theme.span.as_ref().unwrap_or(&origin.entry),
        reason: "主题算法或派生色与本次构建不符",
    })?;
    let mut files = Vec::new();
    match target {
        Target::Browser => {
            files.push(File::new(
                "app/layout.jsx",
                r#"import "./base.css"
export default function Root({children}){return <html><body>{children}</body></html>}"#,
            ));
            files.push(File::new("app/base.css", css));
            if let Some(button) = button {
                navigation::browser(button, &mut files);
                return Ok(Project::new(plan, files));
            }
            let mut page = File::new(
                "app/page.jsx",
                r#"export default function Home(){return <main className="root">"#,
            );
            for t in &content.texts {
                page.contents.push_str(r#"<span className="leaf">{"#);
                page.mark("text", &t.value_span, &quoted(&t.value));
                page.contents.push_str("}</span>");
            }
            page.contents.push_str("</main>}");
            files.push(page);
        }
        Target::WeChat => {
            files.push(File::new("app.js", "App({})"));
            files.push(File::new("app.wxss", css));
            if let Some(button) = button {
                navigation::wechat(button, &mut files);
                return Ok(Project::new(plan, files));
            }
            files.push(File::new("app.json", r#"{"pages":["pages/home/index"]}"#));
            let mut wxml = File::new("pages/home/index.wxml", r#"<view class="root">"#);
            let mut js = File::new("pages/home/index.js", "Page({data:{");
            for (i, t) in content.texts.iter().enumerate() {
                let name = format!("v{i}");
                wxml.contents.push_str(r#"<text class="leaf">{{"#);
                wxml.mark("text", &t.value_span, &name);
                wxml.contents.push_str("}}</text>");
                if i > 0 {
                    js.contents.push(',');
                }
                js.contents.push_str(&name);
                js.contents.push(':');
                js.mark("text", &t.value_span, &quoted(&t.value));
            }
            wxml.contents.push_str("</view>");
            js.contents.push_str("}})");
            files.extend([wxml, js, File::new("pages/home/index.json", "{}")]);
        }
    }
    Ok(Project::new(plan, files))
}

// 正文仅进入 JS 字符串值，不作为 JSX 或 WXML 片段解释。
fn quoted(value: &str) -> String {
    serde_json::to_string(value)
        .expect("字符串可编码为 JSON")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn stylesheet(theme: &Theme, raw: &[u8], target: Target, button: bool) -> Option<String> {
    #[derive(Deserialize)]
    struct Palette<'a> {
        algorithm: &'a str,
        brand: &'a str,
        #[serde(borrow)]
        light: Mode<'a>,
        #[serde(borrow)]
        dark: Mode<'a>,
    }
    #[derive(Deserialize)]
    struct Mode<'a> {
        surface: &'a str,
        #[serde(borrow)]
        text: Ink<'a>,
        #[serde(borrow)]
        solid: Solid<'a>,
    }
    #[derive(Deserialize)]
    struct Solid<'a> {
        foreground: &'a str,
        #[serde(borrow)]
        background: Background<'a>,
    }
    #[derive(Deserialize)]
    struct Background<'a> {
        normal: &'a str,
        hover: &'a str,
        pressed: &'a str,
        disabled: &'a str,
    }
    #[derive(Deserialize)]
    struct Ink<'a> {
        base: &'a str,
    }

    if digest_bytes(include_bytes!("../../../packages/ui/theme.mjs")).ok()? != theme.source
        || digest_bytes(raw).ok()? != theme.digest
    {
        return None;
    }
    let p: Palette = serde_json::from_slice(raw).ok()?;
    if p.brand != theme.brand || p.algorithm != theme.algorithm {
        return None;
    }
    let selector = match target {
        Target::Browser => "body,.root",
        Target::WeChat => "page,.root",
    };
    let rule = |mode: Mode<'_>| {
        let ink = mode.text.base;
        let bg = mode.surface;
        let color = |s: &str| {
            s.strip_prefix('#')
                .is_some_and(|c| c.len() == 6 && c.bytes().all(|b| b.is_ascii_hexdigit()))
        };
        if ![ink, bg, p.brand].into_iter().all(color) {
            return None;
        }
        let mut css = format!(
            "{selector}{{background-color:{bg};color:{ink};--brand:{};}}",
            p.brand
        );
        if button {
            let fg = mode.solid.foreground;
            let b = mode.solid.background;
            if ![fg, b.normal, b.hover, b.pressed, b.disabled]
                .into_iter()
                .all(color)
            {
                return None;
            }
            let active = match target {
                Target::Browser => "button:active",
                Target::WeChat => "button.pressed",
            };
            css.push_str(&format!(
                "button{{background-color:{};color:{fg}}}\
                 button:hover{{background-color:{}}}\
                 {active}{{background-color:{}}}\
                 button[disabled]{{background-color:{};color:{fg}}}",
                b.normal, b.hover, b.pressed, b.disabled
            ));
        }
        Some(css)
    };
    Some(format!(
        "{}@media (prefers-color-scheme: dark){{{}}}.leaf{{white-space:pre-wrap;overflow-wrap:anywhere}}",
        rule(p.light)?,
        rule(p.dark)?
    ))
}

impl From<Error<'_>> for crate::Failure {
    fn from(e: Error<'_>) -> Self {
        let diagnostic = crate::diagnostic::error(e.span, e.reason)
            .suggest("请检查当前生成目标与该位置的页面声明。");
        Self::source(*diagnostic, &[])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_round_trip_preserves_whitespace_and_unicode() {
        let text = "  \"\\ `\u{2028}\u{2029}<>& {{x}} e\u{301}🌿  ";
        let encoded = quoted(text);
        assert!(!encoded.contains(['<', '>', '&', '\u{2028}', '\u{2029}']));
        assert_eq!(serde_json::from_str::<String>(&encoded).unwrap(), text);
    }
}
