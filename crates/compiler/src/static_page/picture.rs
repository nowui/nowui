//! 仅接收按目标与用途核准、离线自足且无执行能力的静态 SVG。浏览器还要求允许直接公开打开。
use super::{Error, File, Target, digest_bytes, quoted};
use nowui_ir::client::{ImageUse, StaticImage};

fn asset<'a>(image: &'a StaticImage, site: &'a ImageUse, svg: &str) -> Result<String, Error<'a>> {
    let entry = image.resources.entries.iter().find(|e| e.name == site.name);
    let Some(entry) = entry.filter(|e| {
        e.byte_length as usize == svg.len()
            && digest_bytes(svg.as_bytes()).ok().as_ref() == Some(&e.sha256)
    }) else {
        return Err(Error {
            span: &site.span,
            reason: "图片材料与本次实际引用的原件不符",
        });
    };
    Ok(format!("/images/{}.svg", entry.sha256))
}

struct Assets<'a, 'b> {
    primary: String,
    backup: Option<(&'a ImageUse, &'b str, String)>,
}

fn assets<'a, 'b>(
    image: &'a StaticImage,
    source: &str,
    fallback: Option<&'b str>,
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
    let primary = asset(image, &image.source, source)?;
    let backup = match (&image.fallback, fallback) {
        (Some(site), Some(svg)) => Some((site, svg, asset(image, site, svg)?)),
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

pub(super) fn browser<'a>(
    image: &'a StaticImage,
    source: &str,
    fallback: Option<&str>,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    let Assets { primary, backup } = assets(image, source, fallback, Target::Browser)?;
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

    let mut js = if backup.is_some() {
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
    } else {
        File::new(
            "app/page.jsx",
            r#"export default function Home() {
  return <main className="root"><"#,
        )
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
    files.push(File::new(format!("public{primary}"), source));
    if let Some((site, svg, path)) = backup {
        // 独立核准的两处使用分别定位，只有文件按内容去重。
        if path != primary {
            files.push(File::new(format!("public{path}"), svg));
        }
        files.push(File::new(
            "app/page.jsx",
            r#"import Picture from "./Picture"
export default function Home() {
  return <main className="root"><Picture /></main>
}"#,
        ));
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
    if fallback.is_none() {
        js.contents.push_str("</main>");
    }
    js.contents.push_str("\n}");
    files.push(js);
    Ok(())
}

pub(super) fn wechat<'a>(
    image: &'a StaticImage,
    source: &str,
    fallback: Option<&str>,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    let Assets { primary, backup } = assets(image, source, fallback, Target::WeChat)?;
    let mut wxml = File::new(
        "pages/home/index.wxml",
        r#"<view class="root"><view class="frame" "#,
    );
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
    files.push(File::new(&primary[1..], source));
    if let Some((site, svg, path)) = backup {
        if path != primary {
            files.push(File::new(&path[1..], svg));
        }
        wxml.contents.push_str("<image wx:else");
        wxml.contents.push_str(ATTR);
        wxml.mark("fallback", &site.span, &path);
        wxml.contents.push_str("\"/>");
        js.contents.push_str(" }\n})");
    } else {
        js.contents.push_str(" } })");
    }
    wxml.contents.push_str("</view></view>");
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
