//! 仅接收按目标与用途核准、离线自足且无执行能力的静态 SVG。浏览器还要求允许直接公开打开。
use super::{
    Error, File, Target,
    image::{BrowserMask, Originals},
    layout, quoted,
};
use nowui_ir::client::{ImageUse, StaticIcon, StaticImage, StaticStack};

struct Assets<'a, 'b> {
    primary: String,
    backup: Option<(&'a ImageUse, &'b str, String)>,
}

fn assets<'a, 'b>(
    image: &'a StaticImage,
    originals: &Originals<'b>,
    target: Target,
) -> Result<Assets<'a, 'b>, Error<'a>> {
    for size in [&image.width, &image.height] {
        if !(1..=4096).contains(&size.value) {
            return Err(Error {
                span: &size.value_span,
                reason: match target {
                    Target::Browser => "浏览器静态图片的展示宽高须在 1 至 4096 之间",
                    Target::WeChat => "微信静态图片的展示宽高须在 1 至 4096 之间",
                },
            });
        }
    }
    let primary = format!("/images/{}.svg", originals.source().entry.sha256);
    let backup = match (&image.fallback, originals.fallback()) {
        (Some(site), Some(o)) => Some((site, o.svg, format!("/images/{}.svg", o.entry.sha256))),
        (None, None) => None,
        _ => {
            return Err(Error {
                span: image.fallback.as_ref().map_or(&image.tag_span, |s| &s.span),
                reason: "图片回退声明与材料不一致",
            });
        }
    };
    Ok(Assets { primary, backup })
}

fn begin_stack(stack: &StaticStack, view: &mut File, target: Target) {
    view.contents.push_str(match target {
        Target::Browser => r#"<div className=""#,
        Target::WeChat => r#"<view class=""#,
    });
    view.mark("stack", &stack.tag_span, "stack");
    view.contents.push_str(r#"">"#);
}

pub(super) fn browser<'a>(
    image: &'a StaticImage,
    stack: Option<&'a StaticStack>,
    originals: &Originals<'_>,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    let Assets { primary, backup } = assets(image, originals, Target::Browser)?;
    let (kind, span, alt) = match (&image.decorative, &image.accessibility_label) {
        (Some(site), None) => ("decorative", site, ""),
        (None, Some(label)) if !label.value.contains(['\0', '\r']) => (
            "accessibilityLabel",
            &label.value_span,
            label.value.as_str(),
        ),
        _ => {
            return Err(Error {
                span: image
                    .accessibility_label
                    .as_ref()
                    .map_or(&image.tag_span, |a| &a.value_span),
                reason: "HTML 首屏不能原样表达图片辅助名称",
            });
        }
    };

    let mut page = File::new("app/page.jsx", "");
    if backup.is_some() {
        page.contents
            .push_str("import Picture from \"./Picture\"\n");
    }
    page.contents.push_str(
        r#"export default function Home() {
  return <main className="root">"#,
    );
    if let Some(s) = stack {
        begin_stack(s, &mut page, Target::Browser);
    }
    let mut picture = backup.as_ref().map(|_| {
        File::new(
            "app/Picture.jsx",
            r#""use client"
import { useEffect, useRef, useState } from "react"

export default function Picture() {
  const [failed, setFailed] = useState(false)
  const primary = useRef(null)
  useEffect(() => {
    const node = primary.current
    if (node && node.complete && node.naturalWidth === 0) setFailed(true)
  }, [])
  function replace(event) {
    if (primary.current && event.currentTarget === primary.current) setFailed(true)
  }
  return <"#,
        )
    });
    let js = if let Some(component) = &mut picture {
        page.contents.push_str("<Picture />");
        component
    } else {
        page.contents.push('<');
        &mut page
    };
    js.mark("image", &image.tag_span, "img");
    js.contents
        .push_str(r#" style={{display:"block"}} width={"#);
    js.mark(
        "width",
        &image.width.value_span,
        &image.width.value.to_string(),
    );
    js.contents.push_str("} height={");
    js.mark(
        "height",
        &image.height.value_span,
        &image.height.value.to_string(),
    );
    js.contents.push_str("} alt={");
    js.mark(kind, span, &quoted(alt));
    js.contents.push('}');
    files.push(File::new(
        format!("public{primary}"),
        originals.source().svg,
    ));
    if let Some((site, svg, path)) = backup {
        // 独立核准的两处使用分别定位，只有文件按内容去重。
        if path != primary {
            files.push(File::new(format!("public{path}"), svg));
        }
        js.contents.push_str(
            r#"
    key={failed ? "fallback" : "primary"} ref={failed ? null : primary}
    onError={failed ? undefined : replace}
    src={failed ? "#,
        );
        js.mark("fallback", &site.span, &quoted(&path));
        js.contents.push_str(" : ");
    } else {
        js.contents.push_str(" src={");
    }
    js.mark("source", &image.source.span, &quoted(&primary));
    js.contents.push_str("} />");
    if let Some(mut component) = picture {
        component.contents.push_str("\n}");
        files.push(component);
    }
    if let Some(s) = stack {
        layout::caption(&s.text, &mut page, None)?;
        page.contents.push_str("</div>");
    }
    page.contents.push_str("</main>\n}");
    files.push(page);
    Ok(())
}

pub(super) fn wechat<'a>(
    image: &'a StaticImage,
    stack: Option<&'a StaticStack>,
    originals: &Originals<'_>,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    let Assets { primary, backup } = assets(image, originals, Target::WeChat)?;
    let mut wxml = File::new("pages/home/index.wxml", r#"<view class="root">"#);
    if let Some(s) = stack {
        begin_stack(s, &mut wxml, Target::WeChat);
    }
    wxml.contents.push_str(r#"<view class="frame" "#);
    let mut js = File::new(
        "pages/home/index.js",
        if backup.is_some() {
            CONTROLLER
        } else {
            "Page({ data: { "
        },
    );
    if let Some(label) = &image.accessibility_label {
        if label.value.contains('\0') {
            return Err(Error {
                span: &label.value_span,
                reason: "图片名称包含空字符",
            });
        }
        wxml.contents
            .push_str(r#"aria-role="img" aria-label="{{label}}""#);
        js.contents.push_str("label: ");
        js.mark(
            "accessibilityLabel",
            &label.value_span,
            &quoted(&label.value),
        );
    } else if let Some(span) = &image.decorative {
        wxml.mark("decorative", span, r#"aria-hidden="true""#);
    } else {
        return Err(Error {
            span: &image.tag_span,
            reason: "缺少图片用途",
        });
    }
    let mut css = File::new("pages/home/index.wxss", ".frame{width:");
    css.mark(
        "width",
        &image.width.value_span,
        &image.width.value.to_string(),
    );
    css.contents.push_str("px;height:");
    css.mark(
        "height",
        &image.height.value_span,
        &image.height.value.to_string(),
    );
    css.contents
        .push_str("px}.picture{display:block;width:100%;height:100%}");
    wxml.contents.push_str("><");
    wxml.mark("image", &image.tag_span, "image");
    if backup.is_some() {
        wxml.contents.push_str(r#" wx:if="{{!backup}}" id="primary" binderror="primaryFailed" bindload="primaryReady""#);
    }
    const ATTR: &str = r#" class="picture" aria-hidden="true" mode="aspectFit" src=""#;
    wxml.contents.push_str(ATTR);
    wxml.mark("source", &image.source.span, &primary);
    wxml.contents.push_str("\"/>");
    files.push(File::new(&primary[1..], originals.source().svg));
    if let Some((site, svg, path)) = backup {
        if path != primary {
            files.push(File::new(&path[1..], svg));
        }
        wxml.contents.push_str("<image wx:else");
        wxml.contents.push_str(ATTR);
        wxml.mark("fallback", &site.span, &path);
        wxml.contents.push_str("\"/>");
    }
    // 正文与装饰图框同级，避免被 aria-hidden 隐藏或随主备图一起替换。
    wxml.contents.push_str("</view>");
    if let Some(s) = stack {
        layout::caption(&s.text, &mut wxml, Some(&mut js))?;
        wxml.contents.push_str("</view>");
    }
    wxml.contents.push_str("</view>");
    js.contents.push_str(if originals.fallback().is_some() {
        " }\n})"
    } else {
        " } })"
    });
    files.extend([
        File::new("app.json", r#"{"pages":["pages/home/index"]}"#),
        File::new("pages/home/index.json", "{}"),
        wxml,
        css,
        js,
    ]);
    Ok(())
}

// 每个物理页只有一个主图。隐藏时只记失败，卸载后拒绝迟到的通知和确认。
// 写入异常不能证明宿主没有接收，不重复提交。
const CONTROLLER: &str = r#"const pages = new WeakMap()

function display(page, state) {
  if (!state.visible || state.phase !== "failed") return
  state.phase = "pending"
  try {
    page.setData({ backup: true }, () => {
      if (pages.get(page) === state && state.phase === "pending") state.phase = "confirmed"
    })
  } catch {
    if (pages.get(page) === state && state.phase === "pending") state.phase = "unknown"
  }
}

function primary(page, event, phase) {
  const state = pages.get(page)
  if (!state || state.phase !== "loading" || event.currentTarget.id !== "primary") return
  state.phase = phase
  if (phase === "failed") display(page, state)
}

Page({
  onLoad() {
    if (!pages.has(this)) pages.set(this, { visible: false, phase: "loading" })
  },
  onShow() {
    const state = pages.get(this)
    if (!state) return
    state.visible = true
    display(this, state)
  },
  onHide() {
    const state = pages.get(this)
    if (state) state.visible = false
  },
  onUnload() { pages.set(this, null) },
  primaryReady(event) { primary(this, event, "loaded") },
  primaryFailed(event) { primary(this, event, "failed") },
  data: { backup: false, "#;

pub(super) fn browser_icon<'a>(
    icon: &'a StaticIcon,
    frame: BrowserMask,
    originals: &Originals<'_>,
    mut css: File,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    let source = originals.source();
    let path = format!("/images/{}.svg", source.entry.sha256);
    let mut page = File::new(
        "app/page.jsx",
        r#"export default function Home(){return <main className="root"><"#,
    );
    page.mark("icon", &icon.tag_span, "span");
    page.contents.push_str(r#" className="icon" "#);
    match (&icon.decorative, &icon.accessibility_label) {
        (Some(s), None) => page.mark("decorative", s, r#"aria-hidden="true""#),
        (None, Some(a)) if !a.value.contains(['\0', '\r']) => {
            page.contents.push_str(r#"role="img" aria-label={"#);
            page.mark("accessibilityLabel", &a.value_span, &quoted(&a.value));
            page.contents.push('}');
        }
        _ => {
            return Err(Error {
                span: icon
                    .accessibility_label
                    .as_ref()
                    .map_or(&icon.tag_span, |a| &a.value_span),
                reason: "当前图标的辅助语义无法原样交付",
            });
        }
    }
    page.contents.push_str(" /></main>}");
    // 只有支持遮罩时才填充前景色，避免在无此能力的环境中出现实心矩形。
    css.contents.push_str(&format!(
        ".icon{{display:block;width:{}px;height:{}px}}",
        frame.width, frame.height
    ));
    css.contents.push_str(
        "@supports (mask-image:none) and (mask-mode:alpha){.icon{background-color:currentColor;mask-image:url(",
    );
    css.mark("source", &icon.source.span, &quoted(&path));
    // 强制配色下仅图标遮罩保留系统前景，页面其余元素继续由系统调整。
    css.contents.push_str(
        ");mask-mode:alpha;mask-position:center;mask-size:contain;mask-repeat:no-repeat}\
         @media (forced-colors:active){.root{background-color:Canvas}\
         .icon{forced-color-adjust:none;color:CanvasText;background-color:CanvasText}}}",
    );
    if source.entry.directional {
        css.mark(
            "directional",
            &source.entry.directional_span,
            ".icon:dir(rtl){transform:scaleX(-1)}",
        );
    }
    files.extend([page, css, File::new(format!("public{path}"), source.svg)]);
    Ok(())
}
