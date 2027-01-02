//! 只接收同版前端已经绑定的客户端源码。协议损坏属于工具故障，不能归咎于业务源码。
mod button;
mod dialog;
mod form;
mod image;
mod layout;
mod list;
mod navigation;
mod show;
mod state;
mod table;
mod tree;

pub use show::ShowProjection;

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
    #[serde(default, deserialize_with = "route_result")]
    result: Option<Box<RouteResult>>,
    destination: Option<Box<Page>>,
}

fn route_result<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Box<RouteResult>>, D::Error> {
    Box::<RouteResult>::deserialize(d).map(Some)
}

fn inside(outer: &SourceSpan, inner: &SourceSpan) -> bool {
    inner.file == outer.file
        && outer.start <= inner.start
        && inner.start < inner.end
        && inner.end <= outer.end
}

fn width(span: &SourceSpan, name: &str) -> bool {
    span.start < span.end && (span.end - span.start) as usize >= name.encode_utf16().count()
}

fn has_label(value: &str) -> bool {
    value.chars().any(|c| !c.is_whitespace() && c != '\u{feff}')
}

fn local(file: &str) -> bool {
    !file.contains(['\\', '\0', ':'])
        && file.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

// 主页和导航目标共用同一条互斥规则。加入新内容时只需在此计入一次。
fn single_content(root: &Content) -> bool {
    let variants = [
        !root.texts.is_empty(),
        root.layout.is_some(),
        root.list.is_some(),
        root.index_list.is_some(),
        root.table.is_some(),
        root.tree.is_some(),
        root.state.is_some(),
        root.dialog.is_some(),
        root.number_input.is_some(),
        root.picker_input.is_some(),
        root.switch_input.is_some(),
        root.choice_input.is_some(),
        root.show.is_some(),
        root.show_list.is_some(),
        root.stack.is_some(),
        root.image.is_some(),
        root.icon.is_some(),
        root.button.is_some(),
        root.reference.is_some(),
        root.finish.is_some(),
    ];
    variants.into_iter().filter(|selected| *selected).count() == 1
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

    fn component_tag(
        &self,
        outer: &SourceSpan,
        span: &SourceSpan,
        name: &SourceSpan,
        import: &SourceSpan,
    ) -> bool {
        inside(outer, span)
            && inside(span, name)
            && span.start < name.start
            && self.imported(span, import)
            && list::separate(import, &self.page.span)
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

    fn valid_contents(&self, approved: Option<(&Candidate<'_>, &str)>) -> bool {
        let p = &self.page;
        let root = &p.root;
        if !self.valid_page(p)
            || p.parameter.is_some()
            || p.result.is_some()
            || root.finish.is_some()
            || root.reference.is_some()
            || !single_content(root)
        {
            return false;
        }
        if let Some((projection, operation_id)) = approved {
            if p.destination.is_some() || self.image_source.is_some() {
                return false;
            }
            return match (&root.show, &root.show_list) {
                (Some(show), None) => {
                    show.query.operation_id == operation_id && self.valid_show(show, projection)
                }
                (None, Some(list)) => {
                    list.query.operation_id == operation_id
                        && self.valid_show_list(list, projection)
                }
                _ => false,
            };
        }
        if root.show.is_some() || root.show_list.is_some() {
            return false;
        }
        if self.image_source.is_some()
            || root.image.is_some()
            || root.icon.is_some()
            || root.stack.is_some()
        {
            return p.destination.is_none() && self.valid_image();
        }
        if let Some(target) = p.destination.as_deref() {
            return single_content(&target.root) && self.valid_navigation(target);
        }
        if let Some(table) = &root.table {
            return matches!(self.target, Target::Web) && self.valid_table(table);
        }
        if let Some(tree) = &root.tree {
            return matches!(self.target, Target::Web) && self.valid_tree(tree);
        }
        if let Some(index) = &root.index_list {
            return matches!(self.target, Target::App) && self.valid_index_list(index);
        }
        if let Some(list) = &root.list {
            return self.valid_list(list);
        }
        if let Some(state) = &root.state {
            return state.route_action.is_none() && self.valid_state(state);
        }
        if let Some(dialog) = &root.dialog {
            return self.valid_dialog(dialog);
        }
        if let Some(picker) = &root.picker_input {
            return self.valid_picker(picker);
        }
        if let Some(number) = &root.number_input {
            return self.valid_number(number);
        }
        if let Some(switch) = &root.switch_input {
            return self.valid_switch(switch);
        }
        if let Some(choice) = &root.choice_input {
            return self.valid_choice(choice);
        }
        if let Some(layout) = &root.layout {
            return self.valid_layout(layout);
        }
        if root.texts.is_empty() {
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
        && has_label(value)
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
            result,
            ..
        } = self;
        let site = PageSite {
            declaration,
            span,
            setup_span,
            render_span,
            path_span,
            parameter,
            result,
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
    checked(source, None)
}

/// 只在原批准和安装代次的复核回调内构造。持有计划本身不能再次接线。
pub struct CurrentShow<'a> {
    pub plan: &'a CheckedPlan,
    generation: &'a str,
}

impl CurrentShow<'_> {
    pub fn generation(&self) -> &str {
        self.generation
    }
}

impl ShowProjection<'_> {
    /// 只检查指定操作的首显绑定，不生成可交付工程。extract 只接收本次查询的
    /// JSON 字节，须结合独立安装记录调用同版 TypeScript 前端，返回本次提取原件。
    pub fn compile(
        self,
        operation_id: &str,
        extract: impl FnOnce(&[u8]) -> Result<Vec<u8>, Failure>,
    ) -> Result<CheckedPlan, Failure> {
        self.with_source(operation_id, extract, |plan, _, _| Ok(plan))
    }

    /// 按宿主已选定的操作重新提取源码并准备接线。复核失败时丢弃准备结果。
    /// 宿主仍须在交付时原子复核批准和安装代次，不得在 bind 中对外发布。
    pub fn prepare<T>(
        self,
        host: crate::static_page::ShowHost<'_, T>,
        extract: impl FnOnce(&[u8]) -> Result<Vec<u8>, Failure>,
    ) -> Result<T, Failure> {
        let generation = self.generation;
        self.with_source(host.operation_id, extract, |plan, projection, source| {
            if host.frontend != source
                || host.candidate
                    != serde_json::to_vec(projection).map_err(|_| Failure::tool("无法编码候选"))?
            {
                return Err(Failure::configuration(
                    "首显宿主输入或安装投影与本次原件不一致",
                ));
            }
            let current = CurrentShow {
                plan: &plan,
                generation,
            };
            crate::static_page::prepare_show(&current, projection, host)
        })
    }

    fn with_source<T>(
        self,
        operation_id: &str,
        extract: impl FnOnce(&[u8]) -> Result<Vec<u8>, Failure>,
        finish: impl FnOnce(CheckedPlan, &Candidate<'_>, &[u8]) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        self.approval
            .with_installation(self.generation, self.current, || {
                let scope = self.approval.scope(self.scope)?;
                let plan = crate::read_plan(self.plan)?;
                let projection = candidate::project(&plan, &scope)?;
                let source = extract(&projection.frontend_query(operation_id)?)?;
                let plan = checked(&source, Some((&projection, operation_id)))?;
                finish(plan, &projection, &source)
            })
    }
}

fn checked(
    source: &[u8],
    approved: Option<(&Candidate<'_>, &str)>,
) -> Result<CheckedPlan, Failure> {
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
