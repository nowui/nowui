//! 仅在同一目标的原批准下编码单图、图文叠放或独立图标。安装与打开仍须由宿主独立核准。
use super::{Bundle, CheckedPlan, Page, Selected, Source, Target, codec, lower_text, select};
use crate::{
    Failure,
    static_page::{
        Error,
        image::{Approval, Assets, Originals, picture, with_icon, with_originals},
    },
};
use nowui_ir::{
    SourceSpan,
    client::{ImageAttribute, ImageEntry},
};

fn member(reference: u32, entry: &ImageEntry) -> Result<codec::ImageMember, Failure> {
    // 原件已按长度和摘要核实。页块只需原摘要字节，不再散列整张图。
    let mut sha256 = [0; 32];
    for (i, byte) in sha256.iter_mut().enumerate() {
        *byte = entry
            .sha256
            .get(2 * i..2 * i + 2)
            .and_then(|s| u8::from_str_radix(s, 16).ok())
            .ok_or_else(|| Failure::configuration("图片摘要无效"))?;
    }
    Ok(codec::ImageMember {
        reference,
        name: entry.name.clone(),
        file: entry.file.clone(),
        width: entry.width,
        height: entry.height,
        directional: entry.directional,
        byte_length: entry.byte_length,
        sha256,
    })
}

/// 由受信构建方为指定原生目标准备页块。归档和批准不得从页块反推。
pub fn prepare_image<'p>(
    plan: &'p CheckedPlan,
    target: Target,
    approval: &Approval<'_, Target>,
    assets: &impl Assets<Target>,
) -> Result<Bundle<'p>, Failure> {
    let selected =
        select(plan, target).map_err(|_| Failure::configuration("图片与原生目标不符"))?;
    let (_, _, content) = selected.first;
    let image = picture(content)
        .filter(|_| selected.second.is_none())
        .ok_or_else(|| Failure::configuration("需要单页静态图片"))?;
    with_originals(
        selected.build_id,
        image,
        target,
        approval,
        assets,
        |originals| encode(selected, target, originals),
    )
}

/// 指定原生目标上的独立单色图标用途。仅限以 boundary.base 在不透明 Page.surface 上绘制。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MonochromeBoundary(pub Target);

/// 只准备已按目标及用途核准原件的页块。安装与每次打开仍须独立核对
/// Usage::MonochromeBoundary、当前主题和承载面、实际布局、方向与解码预算。
pub fn prepare_icon<'p>(
    plan: &'p CheckedPlan,
    target: Target,
    approval: &Approval<'_, MonochromeBoundary>,
    assets: &impl Assets<MonochromeBoundary>,
) -> Result<Bundle<'p>, Failure> {
    let selected =
        select(plan, target).map_err(|_| Failure::configuration("图标与原生目标不符"))?;
    let (_, _, content) = selected.first;
    let icon = content
        .icon
        .as_deref()
        .filter(|_| selected.second.is_none())
        .ok_or_else(|| Failure::configuration("需要单页独立图标"))?;
    with_icon(
        selected.build_id,
        icon,
        MonochromeBoundary(target),
        approval,
        assets,
        |originals| encode(selected, target, originals),
    )
}

fn access<'a>(
    decorative: &'a Option<SourceSpan>,
    label: &'a Option<ImageAttribute<String>>,
    assign: &mut impl FnMut(Source<'a>) -> u32,
) -> Result<codec::ImageAccess, Failure> {
    match (decorative, label) {
        (Some(span), None) => Ok(codec::ImageAccess::Decorative {
            reference: assign(Source::Decorative(span)),
        }),
        (None, Some(label)) => Ok(codec::ImageAccess::Label {
            reference: assign(Source::AccessibilityLabel(label)),
            value: label.value.clone(),
        }),
        _ => Err(Failure::configuration("图片辅助名称与装饰标记不符")),
    }
}

fn encode<'p>(
    selected: Selected<'p>,
    target: Target,
    originals: Originals<'_>,
) -> Result<Bundle<'p>, Failure> {
    let (route, site, content) = selected.first;
    let mut sources = Vec::with_capacity(10);
    let mut assign = |source| {
        sources.push(source);
        sources.len() as u32
    };
    let page = assign(Source::Page(site));
    let root = assign(Source::Content(content));
    let (span, body) = match (picture(content), content.icon.as_deref()) {
        (None, Some(icon)) => {
            let icon_body = codec::Icon {
                reference: assign(Source::Icon(icon)),
                source: member(
                    assign(Source::ImageSource(&icon.source)),
                    originals.source().entry,
                )?,
                access: access(&icon.decorative, &icon.accessibility_label, &mut assign)?,
            };
            (&icon.tag_span, codec::Body::Icon(Box::new(icon_body)))
        }
        (Some(image), None) => {
            let stack = content
                .stack
                .as_deref()
                .map(|s| (assign(Source::Stack(s)), s));
            let reference = assign(Source::Image(image));
            let source = member(
                assign(Source::ImageSource(&image.source)),
                originals.source().entry,
            )?;
            let fallback = match (&image.fallback, originals.fallback()) {
                (Some(site), Some(original)) => {
                    Some(member(assign(Source::ImageFallback(site)), original.entry)?)
                }
                (None, None) => None,
                _ => return Err(Failure::configuration("图片回退用途不符")),
            };
            let width = codec::ImageSize {
                reference: assign(Source::ImageWidth(&image.width)),
                value: image.width.value,
            };
            let height = codec::ImageSize {
                reference: assign(Source::ImageHeight(&image.height)),
                value: image.height.value,
            };
            let image_body = Box::new(codec::Image {
                reference,
                source,
                fallback,
                width,
                height,
                access: access(&image.decorative, &image.accessibility_label, &mut assign)?,
            });
            if let Some((reference, s)) = stack {
                (
                    &s.tag_span,
                    codec::Body::Stack {
                        reference,
                        image: image_body,
                        text: lower_text(&s.text, &mut assign),
                    },
                )
            } else {
                (&image.tag_span, codec::Body::Image(image_body))
            }
        }
        _ => return Err(Failure::configuration("需要单个图片或图标")),
    };
    let bytes = codec::encode(&codec::Page {
        page,
        content: root,
        body,
    })
    .map_err(|e| Error {
        span: e
            .reference
            .and_then(|r| r.checked_sub(1))
            .and_then(|n| sources.get(n as usize))
            .map_or(span, Source::span),
        reason: if content.stack.is_some() && e.reason == codec::Reason::Budget {
            "Stack 的图片成员名、文件路径与正文合计不能超过 49152 个 UTF-8 字节"
        } else {
            "图片页的原件标识、辅助名称或大小不符合原生页块限制"
        },
    })?;
    Ok(Bundle {
        build_id: selected.build_id,
        origin: selected.origin,
        target,
        pages: vec![Page {
            route,
            bytes,
            references: (1..=sources.len() as u32).collect(),
            sources,
        }],
    })
}
