//! 生成静态根页或带一个参数的两页导航。路径只取自生成器固定部分与已核单段，不读取工程文件或运行工程脚本。
mod navigation;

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
) -> Result<Vec<File>, Error<'a>> {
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
                .map(|d| (&d.address, &d.page.path_span)),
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
            push_target.as_ref().map(|d| (&d.route, &d.page.path_span)),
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
        .map(|(b, (path, span))| navigation::Action::from_button(b, path, span))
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
    let mut put = |path: &str, contents: String| {
        files.push(File {
            path: path.into(),
            contents,
        })
    };
    match target {
        Target::Browser => {
            put(
                "app/layout.jsx",
                r#"import "./base.css"
export default function Root({children}){return <html><body>{children}</body></html>}"#
                    .into(),
            );
            put("app/base.css", css);
            if let Some(button) = button {
                navigation::browser(button, &mut put);
                return Ok(files);
            }
            let leaves: String = content
                .texts
                .iter()
                .map(|t| format!(r#"<span className="leaf">{{{}}}</span>"#, quoted(&t.value)))
                .collect();
            put(
                "app/page.jsx",
                format!(
                    r#"export default function Home(){{return <main className="root">{leaves}</main>}}"#
                ),
            );
        }
        Target::WeChat => {
            put("app.js", "App({})".into());
            if let Some(button) = button {
                put("app.wxss", css);
                navigation::wechat(button, &mut put);
                return Ok(files);
            }
            put("app.json", r#"{"pages":["pages/home/index"]}"#.into());
            put("app.wxss", css);
            let mut leaves = String::new();
            let mut data = String::new();
            for (i, text) in content.texts.iter().enumerate() {
                leaves.push_str(&format!(r#"<text class="leaf">{{{{v{i}}}}}</text>"#));
                if i != 0 {
                    data.push(',');
                }
                data.push_str(&format!("v{i}:{}", quoted(&text.value)));
            }
            put(
                "pages/home/index.wxml",
                format!(r#"<view class="root">{leaves}</view>"#),
            );
            put("pages/home/index.js", format!("Page({{data:{{{data}}}}})"));
            put("pages/home/index.json", "{}".into());
        }
    }
    Ok(files)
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
