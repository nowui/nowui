//! 只接收受信侧已按每个用途核准、可直接公开打开、离线自足且无执行能力的静态 SVG 原件。
use super::{Error, File, digest_bytes, quoted};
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

pub(super) fn browser<'a>(
    image: &'a StaticImage,
    source: &str,
    fallback: Option<&str>,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    for size in [&image.width, &image.height] {
        if !(1..=4096).contains(&size.value) {
            return Err(Error {
                span: &size.value_span,
                reason: "浏览器静态图片的展示宽高须在 1 至 4096 之间",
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
