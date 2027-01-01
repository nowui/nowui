//! 只接收同版前端已经绑定的客户端源码。协议损坏属于工具故障，不能归咎于业务源码。
use crate::{Failure, candidate::Target, valid_digest};
use nowui_ir::{Package, SourceSpan, client::*, uuid_v4};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    #[serde(rename = "kind")]
    _kind: Kind,
    target: Target,
    sources: Vec<Source>,
    application: Package,
    entry: SourceSpan,
    sdk: Sdk,
    theme: Theme,
    initial_route: InitialRoute,
    page: Page,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Client,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Page {
    declaration: SourceSpan,
    span: SourceSpan,
    setup_span: SourceSpan,
    render_span: SourceSpan,
    path: String,
    path_span: SourceSpan,
    root: Content,
}

fn inside(outer: &SourceSpan, inner: &SourceSpan) -> bool {
    inner.file == outer.file
        && outer.start <= inner.start
        && inner.start < inner.end
        && inner.end <= outer.end
}

fn local(file: &str) -> bool {
    !file.contains(['\\', '\0', ':'])
        && file.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

impl Input {
    fn valid_source(&self, span: &SourceSpan) -> bool {
        span.start < span.end
            && self
                .sources
                .iter()
                .any(|s| s.file == span.file && span.end <= s.length)
    }

    fn valid_sdk(&self) -> bool {
        let sdk = &self.sdk;
        let name = match self.target {
            Target::Web => "@nowui/web",
            Target::App => "@nowui/app",
        };
        sdk.name == name
            && !sdk.version.is_empty()
            && valid_digest(&sdk.abi)
            && sdk.jsx_import_source == name
            && sdk.jsx_runtime == format!("{name}/jsx-runtime")
            && local(&sdk.declaration)
            && local(&sdk.jsx_declaration)
            && sdk.jsx_files.len() == self.sources.len()
            && self.sources.iter().all(|s| {
                sdk.jsx_files.contains(&s.file)
                    && sdk.references.iter().any(|r| r.span.file == s.file)
            })
            && sdk.references.iter().all(|r| {
                !r.reexport && r.consumer_id == self.application.id && self.valid_source(&r.span)
            })
    }

    fn valid_entry(&self) -> bool {
        let app = &self.application;
        let route = &self.initial_route;
        let theme = &self.theme;
        let Some(color) = theme.brand.strip_prefix('#') else {
            return false;
        };
        uuid_v4(&app.id)
            && !app.name.is_empty()
            && !app.version.is_empty()
            && app.manifest == "package.json"
            && self.entry.file == "src/main.tsx"
            && self.valid_source(&self.entry)
            && route.name == "initialRoute"
            && inside(&self.entry, &route.span)
            && route.declaration == self.page.declaration
            && theme.span.as_ref().is_none_or(|s| inside(&self.entry, s))
            && !theme.algorithm.is_empty()
            && valid_digest(&theme.digest)
            && valid_digest(&theme.source)
            && color.len() == 6
            && color.bytes().all(|b| b.is_ascii_hexdigit())
    }

    fn valid_page(&self) -> bool {
        let p = &self.page;
        let root = &p.root;
        let imported = |span: &SourceSpan| {
            span.file == p.span.file && self.sdk.references.iter().any(|r| r.span == *span)
        };
        let mut end = root.tag_span.end;
        self.valid_source(&p.declaration)
            && self.valid_source(&p.span)
            && p.declaration.file == p.span.file
            && p.declaration.end <= p.span.start
            && p.path.starts_with('/')
            && inside(&p.span, &p.path_span)
            && inside(&p.span, &p.setup_span)
            && inside(&p.setup_span, &p.render_span)
            && inside(&p.render_span, &root.span)
            && inside(&root.span, &root.tag_span)
            && imported(&root.import_span)
            && !root.texts.is_empty()
            && root.texts.iter().all(|text| {
                let ordered = text.span.start >= end;
                end = text.span.end;
                ordered
                    && inside(&root.span, &text.span)
                    && inside(&text.span, &text.tag_span)
                    && imported(&text.import_span)
                    && inside(&text.span, &text.value_span)
                    && text.tag_span.end <= text.value_span.start
                    && !text.value.trim().is_empty()
                    && !text
                        .value
                        .contains(['&', '\r', '\n', '\u{2028}', '\u{2029}'])
                    && text.value.encode_utf16().count()
                        == (text.value_span.end - text.value_span.start) as usize
            })
    }
}

pub fn compile(source: &[u8]) -> Result<Plan, Failure> {
    let input: Input =
        serde_json::from_slice(source).map_err(|_| Failure::tool("客户端前端数据无效"))?;
    let files = &input.sources;
    if !(1..=2).contains(&files.len())
        || files.windows(2).any(|pair| pair[0].file == pair[1].file)
        || !files
            .iter()
            .all(|s| local(&s.file) && s.file.ends_with(".tsx") && valid_digest(&s.sha256))
        || !input.valid_sdk()
        || !input.valid_entry()
        || !input.valid_page()
    {
        return Err(Failure::tool("客户端入口、目标或源码位置不匹配"));
    }
    let origin = Origin {
        compiler_version: env!("CARGO_PKG_VERSION").into(),
        revision: nowui_ir::digest_bytes(source).map_err(Failure::tool)?,
        sources: input.sources,
        application: input.application,
        entry: input.entry,
        sdk: input.sdk,
        theme: input.theme,
        initial_route: input.initial_route,
    };
    let Page {
        declaration,
        span,
        setup_span,
        render_span,
        path,
        path_span,
        root,
    } = input.page;
    let page = PageSite {
        declaration,
        span,
        setup_span,
        render_span,
        path_span,
    };
    let mut plan = match input.target {
        Target::Web => Plan::WebDocument {
            build_id: String::new(),
            origin,
            document: Document {
                address: path,
                page,
                body: root,
            },
        },
        Target::App => Plan::AppNavigation {
            build_id: String::new(),
            origin,
            root: Screen {
                route: path,
                page,
                content: root,
            },
        },
    };
    plan.seal().map_err(Failure::tool)?;
    Ok(plan)
}
