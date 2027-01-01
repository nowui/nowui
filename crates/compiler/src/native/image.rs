//! 仅在同一目标的原批准下编码单页图片。安装与打开仍须由宿主独立核准。
use super::{Bundle, CheckedPlan, Page, Source, Target, codec, select};
use crate::{
    Failure,
    static_page::{
        Error,
        image::{Approval, Assets, with_originals},
    },
};
use nowui_ir::client::ImageEntry;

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
    let (route, site, content) = selected.first;
    let image = content
        .image
        .as_deref()
        .filter(|_| selected.second.is_none())
        .ok_or_else(|| Failure::configuration("需要单页静态图片"))?;
    with_originals(
        selected.build_id,
        image,
        target,
        approval,
        assets,
        |originals| {
            let mut sources = Vec::with_capacity(8);
            let mut assign = |source| {
                sources.push(source);
                sources.len() as u32
            };
            let page = assign(Source::Page(site));
            let root = assign(Source::Content(content));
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
            let access = match (&image.decorative, &image.accessibility_label) {
                (Some(span), None) => codec::ImageAccess::Decorative {
                    reference: assign(Source::Decorative(span)),
                },
                (None, Some(label)) => codec::ImageAccess::Label {
                    reference: assign(Source::AccessibilityLabel(label)),
                    value: label.value.clone(),
                },
                _ => return Err(Failure::configuration("图片辅助名称与装饰标记不符")),
            };
            let bytes = codec::encode(&codec::Page {
                page,
                content: root,
                body: codec::Body::Image(Box::new(codec::Image {
                    reference,
                    source,
                    fallback,
                    width,
                    height,
                    access,
                })),
            })
            .map_err(|e| Error {
                span: e
                    .reference
                    .and_then(|r| r.checked_sub(1))
                    .and_then(|n| sources.get(n as usize))
                    .map_or(&image.tag_span, Source::span),
                reason: "图片页的原件标识、辅助名称或大小不符合原生页块限制",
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
        },
    )
}
