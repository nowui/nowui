//! 生成静态页、单状态页或带一个参数的两页导航。路径只取自生成器固定部分与已核单段，不读取工程文件或运行工程脚本。
mod choice;
mod dialog;
mod form;
pub mod image;
mod layout;
pub(crate) mod list;
mod map;
mod navigation;
mod number;
mod picker;
mod picture;
mod show;
mod state;
mod table;
mod tree;
pub use map::Project;
pub use number::generate_number;
pub use picker::generate_picker;
pub use show::{Capability, ShowHost, View};

use crate::client::{CheckedPlan, CurrentShow};
use nowui_ir::{
    SourceSpan,
    client::{Plan, Theme},
    digest_bytes,
};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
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
    render(plan, target, palette_json, None)
}

pub(super) fn prepare_show<T>(
    current: &CurrentShow<'_>,
    projection: &crate::candidate::Candidate<'_>,
    host: ShowHost<'_, T>,
) -> Result<T, crate::Failure> {
    if current.generation() != host.generation {
        return Err(crate::Failure::configuration(
            "首显宿主的安装代次与本次投影不符",
        ));
    }
    let (build, content) = match (current.plan.plan(), host.target) {
        (
            Plan::WebDocument {
                build_id, document, ..
            },
            Target::Browser,
        ) => (build_id, &document.body),
        (Plan::AppNavigation { build_id, root, .. }, Target::WeChat) => (build_id, &root.content),
        _ => {
            return Err(crate::Failure::configuration(
                "首显查询的目标与本次端构建不符",
            ));
        }
    };
    // 只有同次前端和完整批准投影能进入这里。公开的页面或候选均不含主键依据。
    let encoding = |_| crate::Failure::tool("无法编码首显查询");
    let (view, operation, original, columns) = match (&content.show, &content.show_list) {
        (Some(text), None) => (
            View::Text(text),
            &text.query.operation_id,
            serde_json::to_vec(text).map_err(encoding)?,
            None,
        ),
        (None, Some(list)) if host.target == Target::Browser => {
            let columns = projection
                .show_list_columns(list)
                .ok_or_else(|| crate::Failure::configuration("未获准的首显列表列或排序"))?;
            (
                View::List(list),
                &list.query.operation_id,
                serde_json::to_vec(list).map_err(encoding)?,
                Some(serde_json::to_vec(columns).map_err(encoding)?),
            )
        }
        _ => return Err(crate::Failure::configuration("端计划缺少对应的首显查询")),
    };
    if host.client_build != build
        || host.operation_id != operation
        || host.show != original
        || host.columns != columns.as_deref()
    {
        return Err(crate::Failure::configuration(
            "首显宿主与本次端构建或查询输入不符",
        ));
    }
    let ready = || {
        (host.available)(current, view, Capability::Mask)
            && (!matches!(host.target, Target::WeChat)
                || (host.available)(current, view, Capability::DrainWrites))
    };
    let unavailable =
        || crate::Failure::configuration("无法核实本次展示查询的宿主接线或帧隔离能力");
    if !ready() {
        return Err(unavailable());
    }
    let project = render(
        current.plan,
        host.target,
        host.palette,
        Some(Binding::Show(build, view)),
    )
    .map_err(|e| crate::Failure::source(*crate::diagnostic::error(e.span, e.reason), &[]))?;
    let bound = (host.bind)(current, view, project).ok_or_else(unavailable)?;
    if !ready() {
        return Err(unavailable());
    }
    Ok(bound)
}

fn core_modules(
    digest: &str,
    manifest: &[u8],
    main: &str,
    implementation: Vec<u8>,
    parse: Vec<u8>,
) -> Result<[String; 2], crate::Failure> {
    let invalid = || crate::Failure::tool("控件实现与本次编译的 Core 清单不符");
    if digest_bytes(manifest).map_err(|_| invalid())? != digest {
        return Err(invalid());
    }
    let index: serde_json::Value = serde_json::from_slice(manifest).map_err(|_| invalid())?;
    let module = |path: &str, bytes: Vec<u8>| {
        let hash = digest_bytes(&bytes).map_err(|_| invalid())?;
        if index["files"][path] != hash {
            return Err(invalid());
        }
        String::from_utf8(bytes).map_err(|_| invalid())
    };
    Ok([
        module(main, implementation)?,
        module("dist/parse.js", parse)?,
    ])
}

fn editor_page(route: &str, files: &mut Vec<File>) {
    let (page, parent) = if route == "/" {
        ("app/page.jsx".to_owned(), ".")
    } else {
        (format!("app{route}/page.jsx"), "..")
    };
    files.push(File::new(
        page,
        format!(
            r#"import Editor from "{parent}/Editor"
export default function Home() {{
  return <main className="root"><Editor /></main>
}}"#
        ),
    ));
}

enum Binding<'a> {
    Picker { time: String, parse: String },
    Number { decimal: String, parse: String },
    Icon(image::BrowserMask, image::Originals<'a>),
    Image(image::Originals<'a>),
    Show(&'a str, View<'a>),
    Rows { build: &'a str, budget: u32 },
}

fn render<'a>(
    plan: &'a CheckedPlan,
    target: Target,
    palette_json: &[u8],
    binding: Option<Binding<'_>>,
) -> Result<Project, Error<'a>> {
    if let Plan::AppNavigation { root, .. } = plan.plan()
        && let Some(index) = &root.content.index_list
    {
        return Err(Error {
            span: &index.tag_span,
            reason: "当前目标尚不支持固定索引列表",
        });
    }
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
    if let Some(route) = content.state.as_ref().and_then(|s| s.route_action.as_ref()) {
        return Err(Error {
            span: &route.await_span,
            reason: "当前目标暂不支持导航结果的等待与交付",
        });
    }
    let dialog = content.dialog.as_deref();
    if let Some(dialog) = dialog
        && target != Target::Browser
    {
        return Err(Error {
            span: &dialog.panel.tag_span,
            reason: "微信目标尚不支持受控弹窗",
        });
    }
    let picker = content.picker_input.as_deref();
    if let Some(field) = picker {
        if !matches!(binding, Some(Binding::Picker { .. })) {
            return Err(Error {
                span: &field.input.tag_span,
                reason: match target {
                    Target::Browser => "独立选择器需要本次构建的 Core 实现",
                    Target::WeChat => "微信目标尚不支持日期或时间选择器",
                },
            });
        }
        if route != "/" && navigation::segment(route).is_none() {
            return Err(Error {
                span: &site.path_span,
                reason: "选择器页须使用根路径或受支持的单段路径",
            });
        }
    }
    let state = content.state.as_deref();
    let choice = content.choice_input.as_deref();
    if let Some(choice) = choice
        && target != Target::Browser
    {
        return Err(Error {
            span: &choice.input.tag_span,
            reason: "微信目标尚不支持独立选择组",
        });
    }
    let switch = content.switch_input.as_deref();
    if let Some(switch) = switch
        && target != Target::Browser
    {
        return Err(Error {
            span: &switch.input.tag_span,
            reason: "微信目标尚不支持独立开关",
        });
    }
    let form = state.and_then(|s| s.form.as_deref().map(|f| (s, f)));
    let submitter = form.and_then(|(_, f)| f.submitter.as_deref());
    let form_switch = form.and_then(|(_, f)| f.item.switch.as_deref());
    if let Some((_, form)) = form
        && target != Target::Browser
    {
        return Err(Error {
            span: form_switch
                .map(|s| &s.tag_span)
                .or_else(|| submitter.map(|s| &s.button.tag_span))
                .unwrap_or(&form.tag_span),
            reason: "当前目标尚不支持提交表单并显示正文",
        });
    }
    let number = content.number_input.as_deref();
    if let Some(field) = number {
        if !matches!(binding, Some(Binding::Number { .. })) {
            return Err(Error {
                span: &field.input.tag_span,
                reason: match target {
                    Target::Browser => "独立数值输入需要本次构建的 Core 实现",
                    Target::WeChat => "微信目标尚不支持独立数值输入",
                },
            });
        }
        if route != "/" && navigation::segment(route).is_none() {
            return Err(Error {
                span: &site.path_span,
                reason: "数值输入页须使用根路径或受支持的单段路径",
            });
        }
    }
    if let Some(icon) = &content.icon
        && !matches!(binding, Some(Binding::Icon(..)))
    {
        return Err(Error {
            span: &icon.tag_span,
            reason: "独立图标尚未核实目标展示条件",
        });
    }
    let picture = image::picture(content);
    if let Some(image) = picture
        && !matches!(binding, Some(Binding::Image(_)))
    {
        if let Some(stack) = &content.stack {
            return Err(Error {
                span: &stack.tag_span,
                reason: "Stack 需要本次构建与目标的图片批准及原件",
            });
        }
        return Err(Error {
            span: &image.tag_span,
            reason: "当前目标尚不支持静态图片",
        });
    }
    if let Some(list) = &content.list
        && matches!(target, Target::WeChat)
        && !matches!(binding, Some(Binding::Rows { .. }))
    {
        return Err(Error {
            span: &list.tag_span,
            reason: "当前目标尚不支持固定只读列表",
        });
    }
    if let Some(show) = &content.show_list
        && !matches!(
            (&binding, target),
            (Some(Binding::Show(_, View::List(_))), Target::Browser)
        )
    {
        return Err(Error {
            span: &show.query.span,
            reason: "首显查询列表缺少已核实的展示宿主",
        });
    }
    if let Some(show) = &content.show {
        if !matches!(binding, Some(Binding::Show(_, View::Text(_)))) {
            return Err(Error {
                span: &show.query.span,
                reason: "当前目标尚不支持首显查询",
            });
        }
        if !show.initial.is_empty() {
            return Err(Error {
                span: &show.initial_span,
                reason: "首显查询仅支持空字符串初值",
            });
        }
    }
    let editor = state.and_then(|s| s.input.as_deref().map(|input| (s, input)));
    let label = editor
        .map(|(_, input)| (&input.label, &input.label_span))
        .or_else(|| switch.map(|s| (&s.input.label, &s.input.label_span)))
        .or_else(|| choice.map(|s| (&s.input.label, &s.input.label_span)))
        .or_else(|| picker.map(|p| (&p.input.label, &p.input.label_span)))
        .or_else(|| number.map(|field| (&field.input.label, &field.input.label_span)))
        .or_else(|| form.map(|(_, form)| (&form.item.label, &form.item.label_span)));
    if let Some((text, span)) = label
        && text.contains(['\0', '\r'])
    {
        return Err(Error {
            span,
            reason: match target {
                Target::Browser => "HTML 首屏不能原样保留辅助名称中的空字符或回车符",
                Target::WeChat => "微信首屏不能原样保留辅助名称中的空字符或回车符",
            },
        });
    }
    let state_button = state.and_then(|s| s.button.as_deref().map(|button| (s, button)));
    if let Some((s, button)) = state_button {
        state::check(s, button, target)?;
    }
    if route != "/" && number.is_none() && picker.is_none() {
        return Err(Error {
            span: &site.path_span,
            reason: "静态生成仅支持根路径 /",
        });
    }
    let button = content
        .button
        .as_deref()
        .zip(destination)
        .map(|(b, (path, site, body))| navigation::Action::from_button(b, path, site, body, target))
        .transpose()?;
    let theme = &origin.theme;
    let control = if button.is_some() || state_button.is_some() || dialog.is_some() {
        Control::Button
    } else if picker.is_some() {
        Control::Picker
    } else if form_switch.is_some() {
        Control::SwitchForm
    } else if submitter.is_some() {
        Control::SubmitForm
    } else if switch.is_some() {
        Control::Switch
    } else if choice.is_some() {
        Control::Choice
    } else if label.is_some() {
        Control::Input
    } else if content.icon.is_some() {
        Control::Icon
    } else {
        Control::None
    };
    let mut css = stylesheet(theme, palette_json, target, control).ok_or(Error {
        span: theme.span.as_ref().unwrap_or(&origin.entry),
        reason: "主题算法或派生色与本次构建不符",
    })?;
    if let Some(tree) = content.layout.as_deref() {
        layout::style(tree, target, &mut css);
    }
    if content.stack.is_some() {
        // 同一网格单元内按文档顺序绘制，正文按父宽折行，两项都参与外框计算。
        css.push_str(concat!(
            ".stack{display:grid;width:fit-content;max-width:100%;grid-template-columns:minmax(0,1fr);",
            "align-items:start;justify-items:start;background-color:inherit}",
            ".stack>.leaf{grid-area:1/1;min-width:0;max-width:100%;background-color:inherit}"
        ));
        css.push_str(match target {
            Target::Browser => "body{margin:0}.stack>img{grid-area:1/1;pointer-events:none}",
            Target::WeChat => ".stack>.frame{grid-area:1/1;pointer-events:none}",
        });
    }
    if form.is_some() {
        // 只给标签和编辑器排位。最小列宽随字号增长，单列可收至父内容宽。
        css.push_str("form>label{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,17.5em),1fr));gap:8px;");
        css.push_str(if form_switch.is_some() {
            "align-items:center}"
        } else {
            "align-items:baseline}form>label>input{min-inline-size:0;inline-size:100%}"
        });
        css.push_str("form+.leaf{display:block;margin-block-start:.5em}");
        if submitter.is_some() {
            css.push_str(concat!(
                "form.column{display:flex;flex-direction:column;gap:8px}",
                "form.column>button{align-self:flex-start;max-inline-size:100%}"
            ));
        }
    }
    if target == Target::Browser {
        // 选项以整行标签响应点击。开关和选项已有 40px 操作区，内部图形保持原尺寸。
        let hit = match control {
            Control::Choice => Some("label"),
            Control::Switch => Some("input[role=switch]"),
            Control::Input => Some("input"),
            Control::Button if state_button.is_some() => Some("button"),
            Control::SubmitForm | Control::SwitchForm => {
                Some("form.column input,form.column button")
            }
            _ => None,
        };
        if let Some(selector) = hit {
            if !matches!(control, Control::Choice | Control::Switch) {
                css.push_str(&format!(
                    "{selector}{{font:inherit;box-sizing:border-box;min-block-size:40px}}"
                ));
            }
            css.push_str(&format!(
                "@media (pointer:coarse){{{selector}{{min-block-size:48px}}}}"
            ));
        }
    }
    if state_button.is_some() && matches!(target, Target::Browser) {
        // 正文换行时也要给按钮的键盘焦点环留出页面底色。
        css.push_str(
            ".root>span+button{display:block;max-inline-size:100%;margin-block-start:6px}",
        );
    }
    if button.is_some() && matches!(target, Target::Browser) {
        // 两侧始终预留相同宽度，进度环只占逻辑起点，切换忙态时正文不移动。
        css.push_str(concat!(
            "button[aria-busy]{position:relative;font:inherit;box-sizing:border-box;",
            "max-inline-size:100%;min-block-size:40px;padding-inline:calc(1em + 16px)}",
            "@media (pointer:coarse){button[aria-busy]{min-block-size:48px}}",
            "button[aria-busy=true]::before{content:'';position:absolute;inset-inline-start:8px;",
            "inset-block-start:calc(50% - .5em);box-sizing:border-box;inline-size:1em;block-size:1em;",
            "border:2px solid currentColor;border-radius:50%;clip-path:polygon(0 0,50% 50%,100% 0,100% 100%,0 100%)}"
        ));
    }
    let mut files = Vec::new();
    match target {
        Target::Browser => {
            files.push(File::new(
                "app/layout.jsx",
                r#"import "./base.css"
export default function Root({children}){return <html><body>{children}</body></html>}"#,
            ));
            if content.list.is_some() || content.show_list.is_some() {
                css.push_str(".rows{margin:0;padding:0;list-style:none}.rows>.leaf:empty{min-block-size:1lh}");
            }
            if let Some(dialog) = dialog {
                css.push_str(include_str!("../templates/browser/picker.css"));
                files.push(File::new("app/base.css", css));
                dialog::browser(dialog, &mut files)?;
                return Ok(Project::new(plan, files));
            }
            if let Some(tree) = &content.tree {
                css.push_str(include_str!("../templates/browser/tree.css"));
                files.push(File::new("app/base.css", css));
                tree::browser(tree, &mut files)?;
                return Ok(Project::new(plan, files));
            }
            if content.table.is_some() {
                css.push_str(".root{overflow-x:auto}table{border-collapse:collapse}th,td{text-align:start;vertical-align:top;padding:.5em .75em;border:1px solid currentColor}");
            }
            if let (Some(icon), Some(Binding::Icon(frame, originals))) = (&content.icon, &binding) {
                picture::browser_icon(
                    icon,
                    *frame,
                    originals,
                    File::new("app/base.css", css),
                    &mut files,
                )?;
                return Ok(Project::new(plan, files));
            }
            files.push(File::new("app/base.css", css));
            if let Some(choice) = choice {
                choice::browser(choice, &mut files)?;
                return Ok(Project::new(plan, files));
            }
            if let Some(switch) = switch {
                state::switch(switch, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let (Some(field), Some(Binding::Picker { time, parse })) = (picker, &binding) {
                picker::browser(route, field, time, parse, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let (Some(field), Some(Binding::Number { decimal, parse })) = (number, &binding) {
                number::browser(route, field, decimal, parse, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let (Some(image), Some(Binding::Image(originals))) = (picture, &binding) {
                picture::browser(image, content.stack.as_deref(), originals, &mut files)?;
                return Ok(Project::new(plan, files));
            }
            if let Some(Binding::Show(build, view)) = binding {
                show::browser(view, build, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let Some((state, form)) = form {
                form::browser(state, form, &mut files)?;
                return Ok(Project::new(plan, files));
            }
            if let Some((s, input)) = editor {
                state::editor(s, input, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let Some((s, button)) = state_button {
                state::browser(s, button, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let Some(button) = button {
                navigation::browser(button, &mut files);
                return Ok(Project::new(plan, files));
            }
            let mut page = File::new(
                "app/page.jsx",
                r#"export default function Home(){return <main className="root">"#,
            );
            if let Some(list) = &content.list {
                list::browser(list, &mut page)?;
            } else if let Some(table) = &content.table {
                table::browser(table, &mut page)?;
            } else {
                layout::emit(content, &mut page, None)?;
            }
            page.contents.push_str("</main>}");
            files.push(page);
        }
        Target::WeChat => {
            files.push(File::new("app.js", "App({})"));
            if content.list.is_some() {
                css.push_str(".root>.leaf{display:block}");
            }
            files.push(File::new("app.wxss", css));
            if let (Some(image), Some(Binding::Image(originals))) = (picture, &binding) {
                picture::wechat(image, content.stack.as_deref(), originals, &mut files)?;
                return Ok(Project::new(plan, files));
            }
            if let (Some(list), Some(Binding::Rows { build, budget })) = (&content.list, &binding) {
                list::wechat(list, build, *budget, &mut files)?;
                return Ok(Project::new(plan, files));
            }
            if let Some(Binding::Show(build, View::Text(s))) = binding {
                show::wechat(s, build, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let Some((s, input)) = editor {
                state::wechat_editor(s, input, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let Some((s, button)) = state_button {
                state::wechat(s, button, &mut files);
                return Ok(Project::new(plan, files));
            }
            if let Some(button) = button {
                navigation::wechat(button, &mut files);
                return Ok(Project::new(plan, files));
            }
            files.push(File::new("app.json", r#"{"pages":["pages/home/index"]}"#));
            let mut wxml = File::new("pages/home/index.wxml", r#"<view class="root">"#);
            let mut js = File::new("pages/home/index.js", "Page({data:{");
            layout::emit(content, &mut wxml, Some(&mut js))?;
            wxml.contents.push_str("</view>");
            js.contents.push_str("}})");
            files.extend([wxml, js, File::new("pages/home/index.json", "{}")]);
        }
    }
    Ok(Project::new(plan, files))
}

// 导航、赋值和弹窗共用原生按钮的点击判据。键盘和辅助操作的 detail 可以为零。
fn button_handler(js: &mut File, span: &SourceSpan, name: &str, blocked: impl FnOnce(&mut File)) {
    js.mark("event", span, name);
    js.contents.push_str("(event) {\n    if (");
    blocked(js);
    js.contents.push_str(
        r#" || event.currentTarget.disabled) return
    if (!event.isTrusted || event.defaultPrevented || event.nativeEvent.defaultPrevented) return
    "#,
    );
}

// 与 viewQueue 同口径计入路径、标点和 JSON 转义。多项分块仍由 SDK 统一负责。
fn patch_bytes(path: &str, text: &str) -> usize {
    serde_json::json!({ (path): text }).to_string().len()
}

fn check_wechat_value<'a>(value: &str, span: &'a SourceSpan) -> Result<(), Error<'a>> {
    const LIMIT: usize = 1024 * 1024;
    if value.len() > LIMIT || patch_bytes("value", value) > LIMIT {
        return Err(Error {
            span,
            reason: "微信单次文字更新的 JSON 不能超过 1 MiB",
        });
    }
    Ok(())
}

const WECHAT_VALUE_GUARD: &str = r#"
// 按完整 JSON 的 UTF-8 字节检查单次回显，超限不截断原稿。
const limit = 1024 * 1024

function fits(patch) {
  if (patch.value.length > limit) return false
  let bytes = 0
  for (const c of JSON.stringify(patch)) {
    const code = c.codePointAt(0)
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
    if (bytes > limit) return false
  }
  return true
}
"#;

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

fn browser_text<'a>(value: &str, span: &'a SourceSpan) -> Result<String, Error<'a>> {
    if value.contains(['\0', '\r']) {
        return Err(Error {
            span,
            reason: "HTML 首屏不能原样保留空字符或回车符",
        });
    }
    Ok(quoted(value))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Control {
    None,
    Button,
    Picker,
    SubmitForm,
    SwitchForm,
    Icon,
    Input,
    Switch,
    Choice,
}

fn stylesheet(theme: &Theme, raw: &[u8], target: Target, control: Control) -> Option<String> {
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
        selection: Option<&'a str>,
        #[serde(borrow)]
        text: Ink<'a>,
        #[serde(borrow)]
        focus: Ink<'a>,
        #[serde(borrow)]
        solid: Solid<'a>,
        #[serde(borrow)]
        boundary: Option<Boundary<'a>>,
    }
    #[derive(Deserialize)]
    struct Boundary<'a> {
        base: &'a str,
        #[serde(borrow)]
        checks: Vec<Contrast<'a>>,
    }
    #[derive(Deserialize)]
    struct Contrast<'a> {
        foreground: &'a str,
        background: &'a str,
        usage: &'a str,
        minimum: u8,
        ratio: f64,
        passed: bool,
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
    let switch = matches!(control, Control::Switch | Control::SwitchForm);
    let paired = matches!(
        control,
        Control::SubmitForm | Control::SwitchForm | Control::Picker
    );
    let button = paired || control == Control::Button;
    let input = paired || switch || matches!(control, Control::Input | Control::Choice);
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
        if input || control == Control::Icon {
            let boundary = mode.boundary?;
            let contrasted = |background: &str| {
                boundary.checks.iter().any(|check| {
                    check.foreground == boundary.base
                        && check.background == background
                        && check.usage == "boundary"
                        && check.minimum == 3
                        && check.passed
                        && check.ratio >= 3.0
                })
            };
            if !color(boundary.base) || !contrasted(bg) {
                return None;
            }
            if control == Control::Icon {
                css.push_str(&format!(".icon{{color:{}}}", boundary.base));
            } else if switch || control == Control::Choice {
                let selection = mode.selection?;
                if !color(selection) || !contrasted(selection) {
                    return None;
                }
                css.push_str(&format!(
                    "input{{color:{}}}input:checked::before{{background-color:{selection}}}",
                    boundary.base
                ));
            } else {
                css.push_str(&format!(
                    "input{{font:inherit;background-color:inherit;color:inherit;border:1px solid {};box-sizing:border-box;max-inline-size:100%}}",
                    boundary.base
                ));
            }
        }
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
        if target == Target::Browser && (input || button) {
            // 主题按页面底色核对焦点环，两侧都要留出底色。系统强制配色仍可覆盖。
            let ring = mode.focus.base;
            if !color(ring) {
                return None;
            }
            let focus = if paired {
                "input:focus-visible,button:focus-visible"
            } else if button {
                "button:focus-visible"
            } else {
                "input:focus-visible"
            };
            css.push_str(&format!(
                "{focus}{{outline:2px solid {ring};outline-offset:2px}}"
            ));
        }
        Some(css)
    };
    let mut css = format!(
        "{}@media (prefers-color-scheme: dark){{{}}}.leaf{{white-space:pre-wrap;overflow-wrap:anywhere}}",
        rule(p.light)?,
        rule(p.dark)?
    );
    if control == Control::Input {
        css.push_str("input+.leaf{display:block;margin-block-start:6px}");
    }
    if switch {
        css.push_str(include_str!("../templates/browser/switch.css"));
    }
    if control == Control::Picker {
        css.push_str(include_str!("../templates/browser/picker.css"));
    }
    if control == Control::Choice {
        css.push_str(include_str!("../templates/browser/choice.css"));
    }
    if button && matches!(target, Target::Browser) {
        if control == Control::Button {
            css.push_str("button+[role=alert]{display:block;margin-block-start:6px}");
        }
        // 强制配色下填充可能与页面同色，避免默认立体边框把系统描边色变浅。
        css.push_str("@media (forced-colors:active){button{border-style:solid}}");
    }
    Some(css)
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
    fn wechat_value_counts_json_escapes_but_not_js_source_escapes() {
        let span = SourceSpan {
            file: "home.tsx".into(),
            start: 10,
            end: 20,
        };
        let mut text = String::from("<🌿\n\u{1f}");
        let bytes = r#"{"value":"<🌿\n\u001f"}"#.len();
        text.push_str(&"a".repeat(1_048_576 - bytes));
        assert!(check_wechat_value(&text, &span).is_ok());
        text.push('x');
        assert_eq!(check_wechat_value(&text, &span).unwrap_err().span, &span);
    }

    #[test]
    fn literal_round_trip_preserves_whitespace_and_unicode() {
        let text = "  \"\\ `\u{2028}\u{2029}<>& {{x}} e\u{301}🌿  ";
        let encoded = quoted(text);
        assert!(!encoded.contains(['<', '>', '&', '\u{2028}', '\u{2029}']));
        assert_eq!(serde_json::from_str::<String>(&encoded).unwrap(), text);
    }
}
