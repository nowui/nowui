//! 只接收同版前端已经绑定的客户端源码。协议损坏属于工具故障，不能归咎于业务源码。
mod button;
mod image;
mod layout;
mod list;
mod navigation;
mod show;
mod state;

pub(crate) use show::ShowProjection;

use crate::{
    Failure,
    candidate::{self, Candidate, Target},
    valid_digest,
};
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
    #[serde(default, deserialize_with = "image::source")]
    image_source: Option<image::Originals>,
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
    parameter: Option<Parameter>,
    destination: Option<Box<Page>>,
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
            && sdk.jsx_files.len() + usize::from(self.image_source.is_some()) == self.sources.len()
            && self.sources.iter().all(|s| {
                let declaration = self.image_source.is_some() && s.file == image::INDEX;
                sdk.jsx_files.contains(&s.file) != declaration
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

    fn imported(&self, element: &SourceSpan, at: &SourceSpan) -> bool {
        at.file == element.file && self.sdk.references.iter().any(|r| r.span == *at)
    }

    fn valid_page(&self, p: &Page) -> bool {
        let root = &p.root;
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
            && self.imported(&root.span, &root.import_span)
    }

    fn valid_contents(&self, approved: Option<&Candidate<'_>>) -> bool {
        let p = &self.page;
        let root = &p.root;
        if !self.valid_page(p) || p.parameter.is_some() || root.reference.is_some() {
            return false;
        }
        if let Some(projection) = approved {
            if p.destination.is_some()
                || !root.texts.is_empty()
                || root.state.is_some()
                || root.layout.is_some()
                || root.button.is_some()
                || root.list.is_some()
                || self.image_source.is_some()
                || root.image.is_some()
                || root.icon.is_some()
            {
                return false;
            }
            return match (&root.show, &root.show_list) {
                (Some(show), None) => self.valid_show(show, projection),
                (None, Some(list)) => self.valid_show_list(list, projection),
                _ => false,
            };
        }
        if root.show.is_some() || root.show_list.is_some() {
            return false;
        }
        if self.image_source.is_some() || root.image.is_some() || root.icon.is_some() {
            return p.destination.is_none()
                && root.texts.is_empty()
                && root.list.is_none()
                && root.state.is_none()
                && root.layout.is_none()
                && root.button.is_none()
                && self.valid_image();
        }
        if let Some(list) = &root.list {
            return p.destination.is_none()
                && root.texts.is_empty()
                && root.state.is_none()
                && root.layout.is_none()
                && root.button.is_none()
                && self.valid_list(list);
        }
        if let Some(target) = p.destination.as_deref() {
            return root.state.is_none()
                && target.root.list.is_none()
                && target.root.image.is_none()
                && target.root.icon.is_none()
                && target.root.state.is_none()
                && target.root.show.is_none()
                && target.root.show_list.is_none()
                && root.layout.is_none()
                && target.root.layout.is_none()
                && self.valid_navigation(target);
        }
        if let Some(state) = &root.state {
            return root.texts.is_empty()
                && root.button.is_none()
                && root.layout.is_none()
                && self.valid_state(state);
        }
        if let Some(layout) = &root.layout {
            return root.texts.is_empty() && root.button.is_none() && self.valid_layout(layout);
        }
        if root.button.is_some() || root.texts.is_empty() {
            return false;
        }
        let mut end = root.tag_span.end;
        for text in &root.texts {
            if text.span.start < end
                || !inside(&root.span, &text.span)
                || !inside(&text.span, &text.tag_span)
                || !self.imported(&text.span, &text.import_span)
                || text.tag_span.end > text.value_span.start
                || !literal(&text.span, &text.value_span, &text.value)
            {
                return false;
            }
            end = text.span.end;
        }
        true
    }
}

fn literal(tag: &SourceSpan, value_span: &SourceSpan, value: &str) -> bool {
    inside(tag, value_span)
        && !value.trim().is_empty()
        && !value.contains(['&', '\r', '\n', '\u{2028}', '\u{2029}'])
        && value.encode_utf16().count() == (value_span.end - value_span.start) as usize
}

impl Page {
    fn parts(self) -> (String, PageSite, Content) {
        let Self {
            declaration,
            span,
            setup_span,
            render_span,
            path,
            path_span,
            root,
            parameter,
            ..
        } = self;
        let site = PageSite {
            declaration,
            span,
            setup_span,
            render_span,
            path_span,
            parameter,
        };
        (path, site, root)
    }

    fn document(self) -> Document {
        let (address, page, body) = self.parts();
        Document {
            address,
            page,
            body,
        }
    }

    fn screen(self) -> Screen {
        let (route, page, content) = self.parts();
        Screen {
            route,
            page,
            content,
        }
    }
}

/// 目标生成只能借用同次编译核过的结果。直接反序列化的 Plan 不能替代本次绑定。
#[derive(Debug, serde::Serialize)]
#[serde(transparent)]
pub struct CheckedPlan(Plan);

impl CheckedPlan {
    pub fn plan(&self) -> &Plan {
        &self.0
    }
}

/// source 必须来自本次调用的受信 TypeScript 前端，不能把外部产物作为前端输入。
pub fn compile(source: &[u8]) -> Result<CheckedPlan, Failure> {
    compile_frontend(None, |_| Ok(source))
}

/// 由同一次受信提取取得源码事实。首显路径仅向前端借出本次完整投影，
/// 不接受离线候选或先前生成的端计划，安装代次和批准都要在返回前复核。
pub(crate) fn compile_frontend<B: AsRef<[u8]>>(
    show: Option<ShowProjection<'_>>,
    extract: impl FnOnce(Option<&Candidate<'_>>) -> Result<B, Failure>,
) -> Result<CheckedPlan, Failure> {
    prepare_frontend::<_, ()>(show, extract, None).map(|(plan, _)| plan)
}

/// 只在原批准和安装代次的复核回调内构造。持有计划本身不能再次接线。
pub(crate) struct CurrentShow<'a> {
    pub plan: &'a CheckedPlan,
    generation: &'a str,
}

impl CurrentShow<'_> {
    pub fn generation(&self) -> &str {
        self.generation
    }
}

/// 同次编译及宿主接线共享批准和安装代次，复核通过后才向调用方交出准备结果。
pub(crate) fn prepare_frontend<B: AsRef<[u8]>, T>(
    show: Option<ShowProjection<'_>>,
    extract: impl FnOnce(Option<&Candidate<'_>>) -> Result<B, Failure>,
    host: Option<crate::static_page::ShowHost<'_, T>>,
) -> Result<(CheckedPlan, Option<T>), Failure> {
    let Some(task) = show else {
        if host.is_some() {
            return Err(Failure::configuration("首显接线缺少独立投影"));
        }
        return Ok((checked(extract(None)?.as_ref(), None)?, None));
    };
    task.approval
        .with_installation(task.generation, task.current, || {
            let scope = task.approval.scope(task.scope)?;
            let plan = crate::read_plan(task.plan)?;
            let projection = candidate::project(&plan, &scope)?;
            let source = extract(Some(&projection))?;
            let source = source.as_ref();
            if let Some(host) = &host
                && (host.frontend != source
                    || host.candidate
                        != serde_json::to_vec(&projection)
                            .map_err(|_| Failure::tool("无法编码候选"))?)
            {
                return Err(Failure::configuration(
                    "首显宿主输入或安装投影与本次原件不一致",
                ));
            }
            let checked = checked(source, Some(&projection))?;
            let output = host
                .map(|host| {
                    let current = CurrentShow {
                        plan: &checked,
                        generation: task.generation,
                    };
                    crate::static_page::prepare_show(&current, &projection, host)
                })
                .transpose()?;
            Ok((checked, output))
        })
}

fn checked(source: &[u8], approved: Option<&Candidate<'_>>) -> Result<CheckedPlan, Failure> {
    let mut input: Input =
        serde_json::from_slice(source).map_err(|_| Failure::tool("客户端前端数据无效"))?;
    let files = &input.sources;
    if !(1..=3).contains(&files.len())
        || files.windows(2).any(|pair| {
            pair[0]
                .file
                .encode_utf16()
                .cmp(pair[1].file.encode_utf16())
                .is_ge()
        })
        || !files.iter().all(|s| {
            if input.image_source.is_some() && s.file == image::INDEX {
                return valid_digest(&s.sha256);
            }
            local(&s.file)
                && s.file.ends_with(".tsx")
                && valid_digest(&s.sha256)
                && (s.file == input.entry.file
                    || s.file == input.page.span.file
                    || input
                        .page
                        .destination
                        .as_ref()
                        .is_some_and(|d| d.span.file == s.file))
        })
        || !input.valid_sdk()
        || !input.valid_entry()
        || !input.valid_contents(approved)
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
    let target = input.page.destination.take();
    let mut plan = match input.target {
        Target::Web => Plan::WebDocument {
            build_id: String::new(),
            origin,
            document: input.page.document(),
            destination: target.map(|p| Box::new(p.document())),
        },
        Target::App => Plan::AppNavigation {
            build_id: String::new(),
            origin,
            root: input.page.screen(),
            push_target: target.map(|p| Box::new(p.screen())),
        },
    };
    plan.seal().map_err(Failure::tool)?;
    Ok(CheckedPlan(plan))
}
