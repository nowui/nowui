use nowui_client::native::{Failure as BlockError, Target};
use nowui_compiler::{Failure, client, native, static_page};
use nowui_ir::client::{Layout, Plan};
use serde::Deserialize;
use std::{
    ffi::{OsStr, OsString},
    fs::{self, File},
    io::{self, Write},
    path::Path,
};

enum Output {
    Project(static_page::Target),
    Bundle(Target),
}

fn output(name: &OsStr) -> Result<Output, Failure> {
    Ok(match name.to_str() {
        Some("browser") => Output::Project(static_page::Target::Browser),
        Some("wechat") => Output::Project(static_page::Target::WeChat),
        Some("macOS") => Output::Bundle(Target::MacOs),
        Some("windows") => Output::Bundle(Target::Windows),
        Some("linux") => Output::Bundle(Target::Linux),
        Some("iOS") => Output::Bundle(Target::Ios),
        Some("android") => Output::Bundle(Target::Android),
        Some("harmonyOS") => Output::Bundle(Target::HarmonyOs),
        _ => return Err(Failure::configuration("请选择已支持的客户端目标")),
    })
}

// 路径仅来自工具内固定文件名、已核路由段和受限页号。只写新目录，不覆盖应用或先前的构建。
fn save(root: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let file = root.join(name);
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    File::create_new(file)?.write_all(bytes)
}

fn write_error(error: io::Error) -> Failure {
    Failure::tool(format!("写入客户端产物失败，请丢弃本次不完整输出。{error}"))
}

fn block_error(error: BlockError) -> Failure {
    Failure::configuration(format!(
        "原生目标生成失败，页号 {}，原因 {:?}",
        error.page, error.reason
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PageInput {
    source: String,
    palette: String,
}

// 仅从已选工具前端的同一安装取原件，不执行消费工程的脚本。
fn compiler_dist() -> Result<std::path::PathBuf, Failure> {
    let mut entry = super::frontend()?;
    entry.pop(); // frontend.js
    entry.pop(); // api
    Ok(entry)
}

fn tool_file(dist: &Path, file: &str) -> Result<Vec<u8>, Failure> {
    super::read_file(dist.join(file).as_os_str())
        .map_err(|_| Failure::tool("编译工具缺少同版 Core 模块"))
}

// 原生页块只取已核值，不携带 JS 实现。生成前复核本次前端使用的 Core 清单。
fn check_core(digest: &str, reason: &'static str) -> Result<(), Failure> {
    let core = tool_file(&compiler_dist()?, "core.json")?;
    if nowui_ir::digest_bytes(&core).map_err(Failure::tool)? != digest {
        return Err(Failure::tool(reason));
    }
    Ok(())
}

pub(super) fn run(args: &[OsString]) -> Result<(), Failure> {
    let [name, _, entry, dest] = args else {
        return Err(Failure::configuration(
            "用法：nowui-compiler generate <目标> <tsconfig.json> <相对入口.tsx> <新目录>",
        ));
    };
    let target = output(name)?;
    if Path::new(entry).extension() != Some(OsStr::new("tsx")) {
        return Err(Failure::configuration("生成目标工程需要客户端入口"));
    }
    let root = Path::new(dest);
    let create = || {
        fs::create_dir(root).map_err(|e| Failure::configuration(format!("需要新的输出目录。{e}")))
    };
    let raw = super::analyze(&args[1..3], matches!(target, Output::Project(_)))?;
    let plan = match target {
        Output::Project(t) => {
            let input: PageInput = serde_json::from_slice(&raw)
                .map_err(|_| Failure::tool("前端没有交付同版调色板和客户端输入"))?;
            let plan = client::compile(input.source.as_bytes())?;
            let palette = input.palette.as_bytes();
            let project = if t == static_page::Target::Browser
                && matches!(plan.plan(), Plan::WebDocument { document, .. } if document.body.picker_input.is_some())
            {
                let dist = compiler_dist()?;
                static_page::generate_picker(
                    &plan,
                    palette,
                    &tool_file(&dist, "core.json")?,
                    tool_file(&dist, "time/time.js")?,
                    tool_file(&dist, "time/parse.js")?,
                )?
            } else if t == static_page::Target::Browser
                && matches!(plan.plan(), Plan::WebDocument { document, .. } if document.body.number_input.is_some())
            {
                let dist = compiler_dist()?;
                static_page::generate_number(
                    &plan,
                    palette,
                    &tool_file(&dist, "core.json")?,
                    tool_file(&dist, "number/decimal.js")?,
                    tool_file(&dist, "number/parse.js")?,
                )?
            } else {
                static_page::generate(&plan, t, palette)?
            };
            let sources = project.source_map().map_err(Failure::tool)?;
            create()?;
            save(root, "source-map.json", &sources).map_err(write_error)?;
            let directory = root.join("project");
            for file in project.files() {
                save(&directory, &file.path, file.contents.as_bytes()).map_err(write_error)?;
            }
            plan
        }
        Output::Bundle(t) => {
            let plan = client::compile(&raw)?;
            let content = match plan.plan() {
                Plan::WebDocument { document, .. } => &document.body,
                Plan::AppNavigation { root, .. } => &root.content,
            };
            if let Some(route) = content
                .state
                .as_ref()
                .and_then(|state| state.route_action.as_ref())
                && (t != Target::MacOs || !matches!(plan.plan(), Plan::WebDocument { .. }))
            {
                return Err(Failure::from(static_page::Error {
                    span: &route.await_span,
                    reason: "原生导航结果的等待与交付仅支持 macOS 的 Web 工程",
                }));
            }
            if let Some(dialog) = &content.dialog
                && (t != Target::MacOs || !matches!(plan.plan(), Plan::WebDocument { .. }))
            {
                return Err(Failure::from(static_page::Error {
                    span: &dialog.panel.tag_span,
                    reason: "原生受控弹窗仅支持 macOS 的 Web 工程",
                }));
            }
            if let Some(picker) = &content.picker_input {
                if t != Target::MacOs || !matches!(plan.plan(), Plan::WebDocument { .. }) {
                    return Err(Failure::from(static_page::Error {
                        span: &picker.input.tag_span,
                        reason: "原生日期或时间选择器仅支持 macOS 的 Web 工程",
                    }));
                }
                check_core(&picker.core_digest, "Core 清单与本次选择器的构建不符")?;
            }
            if let Some(number) = &content.number_input {
                if t != Target::Android || !matches!(plan.plan(), Plan::AppNavigation { .. }) {
                    return Err(Failure::from(static_page::Error {
                        span: &number.input.tag_span,
                        reason: "原生数值输入仅支持 Android 的 App 工程",
                    }));
                }
                check_core(&number.core_digest, "Core 清单与本次数值输入的构建不符")?;
            }
            let bundle = native::compile(&plan, t).map_err(|error| {
                if let Plan::WebDocument {
                    destination: Some(target),
                    ..
                } = plan.plan()
                    && let Some(state) = &content.state
                    && let Some(action) = &state.route_action
                    && let (Some(parameter), Some(result), Some(finish)) = (
                        &target.page.parameter,
                        &target.page.result,
                        &target.body.finish,
                    )
                {
                    use nowui_client::native::Reason;
                    let button = &action.button;
                    let input = &button.navigation.parameter;
                    let output = &finish.call.argument;
                    // 两页固定指令分别计费。即便同名或同文也只标出实际越界的引用。
                    let (value, span) = match (error.page, error.reference) {
                        (0, Some(4)) => (&state.initial, &state.initial_span),
                        (0, Some(6)) => (&button.value, &button.value_span),
                        (0, Some(10)) => (&input.name, &input.span),
                        (0, Some(11)) => (&input.value, &input.value_span),
                        (0, Some(13)) => (&result.name, &action.field_span),
                        (1, Some(18)) => (&parameter.name, &parameter.span),
                        (1, Some(19)) => (&result.name, &result.name_span),
                        (1, Some(24)) => (&output.name, &output.span),
                        (1, Some(25)) => (&output.value, &output.value_span),
                        _ => return block_error(error),
                    };
                    let reason = match error.reason {
                        Reason::Budget => "导航页文字按使用次数合计不能超过 49152 个 UTF-8 字节",
                        Reason::Encoding if value.contains('\0') => "原生导航页文字不能含空字符",
                        _ => return block_error(error),
                    };
                    return Failure::from(static_page::Error { span, reason });
                }
                if let Some(dialog) = &content.dialog {
                    use nowui_client::native::Reason;
                    let panel = &dialog.panel;
                    let (value, span) = match error.reference {
                        Some(6) => (&dialog.result.initial, &dialog.result.initial_span),
                        Some(8) => (&dialog.button.value, &dialog.button.value_span),
                        Some(15) => (&panel.title, &panel.title_span),
                        Some(16) => (&panel.text.value, &panel.text.value_span),
                        Some(19) => {
                            let update = panel.confirm.update.as_ref().expect("已核确认先更新结果");
                            (&update.value, &update.value_span)
                        }
                        _ => return block_error(error),
                    };
                    let reason = match error.reason {
                        Reason::Budget => "弹窗页文字按使用次数合计不能超过 49152 个 UTF-8 字节",
                        Reason::Encoding if value.contains('\0') => "原生弹窗页文字不能含空字符",
                        _ => return block_error(error),
                    };
                    return Failure::from(static_page::Error { span, reason });
                }
                // 固定引用 1–8 后，只有显式 disabled 另占一项。按编码器退回的原引用定位。
                if let Some(choice) = &content.choice_input
                    && let Some(reference) = error.reference
                    && let Some(index) =
                        reference.checked_sub(9 + u32::from(choice.input.disabled.is_some()))
                    && let Some(option) = choice.input.options.get(index as usize)
                {
                    let (span, reason) = match error.reason {
                        nowui_client::native::Reason::Budget => (
                            &option.span,
                            "原生选择组最多支持 504 项，显式声明 disabled 时最多 503 项",
                        ),
                        nowui_client::native::Reason::Encoding if option.label.contains('\0') => {
                            (&option.label_span, "原生选项名称不能含空字符")
                        }
                        _ => return block_error(error),
                    };
                    return Failure::from(static_page::Error { span, reason });
                }
                // 单页 Wrap 的前三个引用固定为页面、Page、Wrap。同文项仍各占一个引用。
                if let Some(Layout::Wrap(wrap)) = content.layout.as_deref()
                    && error.reason == nowui_client::native::Reason::Budget
                    && let Some(index) = error.reference.and_then(|r| r.checked_sub(4))
                    && let Some(Layout::Text(text)) = wrap.children.get(index as usize)
                {
                    return Failure::from(static_page::Error {
                        span: &text.value_span,
                        reason: "原生 Wrap 页块最多支持 256 种不同正文",
                    });
                }
                if let Some(state) = &content.state
                    && let Some(form) = &state.form
                {
                    use nowui_client::native::Reason;
                    use nowui_ir::client::FormEditor;
                    let Some(editor) = form.editor() else {
                        return block_error(error);
                    };
                    let button = form.submitter.as_ref().map(|s| &s.button);
                    if error.reason == Reason::Capability {
                        let (span, reason) = match editor {
                            FormEditor::Input(..) => (
                                button.map_or(&form.tag_span, |b| &b.tag_span),
                                "单文本表单的原生页块目前只支持 macOS",
                            ),
                            FormEditor::Switch(control, ..) => {
                                (&control.tag_span, "单开关表单的原生页块目前只支持 macOS")
                            }
                        };
                        return Failure::from(static_page::Error { span, reason });
                    }
                    // 以编码器首次拒绝的引用定位。开关初值不占字符串，提交时的两支各占一次。
                    let (value, span): (&str, _) = match (error.reference, editor, button) {
                        (Some(4), ..) => (&state.initial, &state.initial_span),
                        (Some(6), ..) => (&form.name, &form.name_span),
                        (Some(7), FormEditor::Input(_, draft), _) => (draft, &form.value_span),
                        (Some(13), FormEditor::Switch(_, _, b), _) => {
                            (&b.when_true.value, &b.when_true.value_span)
                        }
                        (Some(14), FormEditor::Switch(_, _, b), _) => {
                            (&b.when_false.value, &b.when_false.value_span)
                        }
                        (Some(15), FormEditor::Input(..), None)
                        | (Some(16), FormEditor::Input(..), Some(_))
                        | (Some(18), FormEditor::Switch(..), Some(_)) => {
                            (&form.item.label, &form.item.label_span)
                        }
                        (Some(20), FormEditor::Input(..), Some(b))
                        | (Some(22), FormEditor::Switch(..), Some(b)) => (&b.value, &b.value_span),
                        _ => return block_error(error),
                    };
                    let reason = match error.reason {
                        Reason::Budget => "表单文字按使用次数合计不能超过 49152 个 UTF-8 字节",
                        Reason::Encoding if value.contains('\0') => "原生表单文字不能含空字符",
                        _ => return block_error(error),
                    };
                    return Failure::from(static_page::Error { span, reason });
                }
                let label = content
                    .state
                    .as_ref()
                    .and_then(|s| s.input.as_ref())
                    .map(|input| (&input.label, &input.label_span))
                    .or_else(|| {
                        content
                            .switch_input
                            .as_ref()
                            .map(|s| (&s.input.label, &s.input.label_span))
                    })
                    .or_else(|| {
                        content
                            .choice_input
                            .as_ref()
                            .map(|s| (&s.input.label, &s.input.label_span))
                    })
                    .or_else(|| {
                        content
                            .picker_input
                            .as_ref()
                            .map(|p| (&p.input.label, &p.input.label_span))
                    })
                    .or_else(|| {
                        content
                            .number_input
                            .as_ref()
                            .map(|n| (&n.input.label, &n.input.label_span))
                    });
                if let Some((label, span)) = label {
                    let reason = match error.reason {
                        nowui_client::native::Reason::Budget => {
                            if content.picker_input.is_some() {
                                "选择器名称与规范初值合计不能超过 49152 个 UTF-8 字节"
                            } else {
                                "输入控件的辅助名称超过原生页块文本上限"
                            }
                        }
                        nowui_client::native::Reason::Encoding if label.contains('\0') => {
                            "原生输入控件的辅助名称不能含空字符"
                        }
                        _ => return block_error(error),
                    };
                    return Failure::from(static_page::Error { span, reason });
                }
                if let Some(index) = &content.index_list
                    && t != Target::Ios
                {
                    return Failure::from(static_page::Error {
                        span: &index.tag_span,
                        reason: "固定索引列表当前只支持 iOS 原生目标",
                    });
                }
                if let Some(tree) = &content.tree {
                    use nowui_client::native::Reason;
                    // 引用 3 是树本身，后续每个前序项只占一个引用。
                    let node = error
                        .reference
                        .and_then(|r| r.checked_sub(4))
                        .and_then(|i| tree.nodes.get(i as usize));
                    let (span, reason) = match (&error.reason, node) {
                        (Reason::Budget, Some(node)) => {
                            (&node.key_span, "原生树在 Page 和 Tree 下最多支持 14 层节点")
                        }
                        (Reason::Encoding, Some(node)) if node.text.contains('\0') => {
                            (&node.text_span, "原生树的节点正文不能含空字符")
                        }
                        (Reason::Encoding, None) if tree.label.contains('\0') => {
                            (&tree.label_span, "原生树名称不能含空字符")
                        }
                        _ => return block_error(error),
                    };
                    return Failure::from(static_page::Error { span, reason });
                }
                // 按编码顺序找首个无法显示的原值。只有显式入列的行键才参与正文检查。
                if let Some(table) = &content.table
                    && error.reason == nowui_client::native::Reason::Encoding
                {
                    let titles = table.columns.iter().map(|c| (&c.title, &c.title_span));
                    let cells = table
                        .rows
                        .iter()
                        .flat_map(|row| &row.cells)
                        .map(|c| (&c.text, &c.text_span));
                    if let Some((_, span)) =
                        titles.chain(cells).find(|(value, _)| value.contains('\0'))
                    {
                        return Failure::from(static_page::Error {
                            span,
                            reason: "原生表格的列标题和单元格正文不能含空字符",
                        });
                    }
                }
                if let Some(icon) = &content.icon
                    && error.reason == nowui_client::native::Reason::Capability
                {
                    return Failure::from(static_page::Error {
                        span: &icon.tag_span,
                        reason: "独立图标尚未核实目标展示条件",
                    });
                }
                if let Some(stack) = &content.stack
                    && error.reason == nowui_client::native::Reason::Capability
                {
                    return Failure::from(static_page::Error {
                        span: &stack.tag_span,
                        reason: "Stack 需要本次构建与目标的图片批准及原件",
                    });
                }
                if let Some(image) = &content.image
                    && error.reason == nowui_client::native::Reason::Capability
                {
                    return Failure::from(static_page::Error {
                        span: &image.tag_span,
                        reason: "原生目标尚不支持静态图片",
                    });
                }
                block_error(error)
            })?;
            let manifest = bundle.manifest().map_err(block_error)?;
            let sources = bundle.source_map().map_err(block_error)?;
            create()?;
            save(root, "source-map.json", &sources).map_err(write_error)?;
            for (i, page) in bundle.pages().iter().enumerate() {
                save(root, &format!("bundle/{i}.bin"), page.bytes()).map_err(write_error)?;
            }
            save(root, "bundle/manifest.json", &manifest).map_err(write_error)?;
            plan
        }
    };
    // 工具侧原件和来源位置不进入目标工程或原生清单目录。
    let bytes = serde_json::to_vec(&plan).map_err(|e| Failure::tool(e.to_string()))?;
    save(root, "plan.json", &bytes).map_err(write_error)
}
