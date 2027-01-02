//! 按本次构建和独立目标核对静态图片原件。工程清单不能签发许可。
use super::{Binding, CheckedPlan, Error, Plan, Project, Target, render};
use crate::{Failure, valid_digest};
use nowui_ir::client::{ImageEntry, ImageResources, ImageUse, StaticIcon, StaticImage};

/// 由独立安装记录固定的逻辑成员。即使两份素材同字节，也要分别核对。
#[derive(PartialEq, Eq)]
pub struct Member<'a> {
    pub name: &'a str,
    pub file: &'a str,
    pub sha256: &'a str,
    pub width: u64,
    pub height: u64,
    pub directional: bool,
}

/// 一次批准覆盖指定目标上原构建的全部展示用途。撤回后重新批准须换代。
#[derive(PartialEq, Eq)]
pub struct Approval<'a, T = Target> {
    pub target: T,
    /// 需要由 Graph 精确表示的正安全整数。
    pub generation: u64,
    pub build_id: &'a str,
    pub archive_sha256: &'a str,
    pub source: Member<'a>,
    pub fallback: Option<Member<'a>>,
}

/// 只能接入已核实归档、目标、渠道和分发许可的安装宿主。
/// 仅限获准随目标分发的自足静态 SVG，浏览器还须允许直接公开打开。
/// 禁止脚本、外部引用和私人内容。微信须另核当前基础库的格式及辅助语义支持。
/// 宿主在读取时须原子复核同一批准及成员，不能按工程路径查找或执行文件。
pub trait Assets<T = Target> {
    fn archive_sha256(&self) -> &str;
    fn current(&self) -> Option<Approval<'_, T>>;
    fn svg(&self, approval: &Approval<'_, T>, member: &Member<'_>) -> Option<&str>;
}

fn unavailable() -> Failure {
    Failure::configuration("静态图片的公开分发许可、安装或原件不符")
}

struct Selection<'a> {
    kind: &'static str,
    resources: &'a ImageResources,
    source: &'a ImageUse,
    fallback: Option<&'a ImageUse>,
}

fn selected<'a>(
    image: &Selection<'a>,
    usage: &ImageUse,
    member: &Member<'_>,
) -> Result<&'a ImageEntry, Failure> {
    // 清单按源码排序，回退属性可以出现在主图之前。
    image
        .resources
        .entries
        .iter()
        .find(|entry| {
            entry.kind == image.kind
                && usage.name == entry.name
                && entry.name == member.name
                && entry.file == member.file
                && entry.file.ends_with(".svg")
                && entry.sha256 == member.sha256
                && entry.width == member.width
                && entry.height == member.height
                && entry.directional == member.directional
        })
        .ok_or_else(unavailable)
}

/// 只准备未发布的工程。安装端实际投用时仍须核对原批准及当前代次。
pub fn prepare(
    plan: &CheckedPlan,
    palette: &[u8],
    approval: &Approval<'_>,
    assets: &impl Assets,
) -> Result<Project, Failure> {
    let (build_id, content) = match (plan.plan(), approval.target) {
        (
            Plan::WebDocument {
                build_id, document, ..
            },
            Target::Browser,
        ) => (build_id, &document.body),
        (Plan::AppNavigation { build_id, root, .. }, Target::WeChat) => (build_id, &root.content),
        _ => return Err(Failure::configuration("静态图片批准与本次生成目标不符")),
    };
    if let Some(stack) = &content.stack {
        return Err(Error {
            span: &stack.tag_span,
            reason: "当前目标尚不支持 Stack 图文叠放",
        }
        .into());
    }
    let image = content
        .image
        .as_deref()
        .ok_or_else(|| Failure::configuration("页面没有静态图片"))?;

    with_originals(
        build_id,
        image,
        approval.target,
        approval,
        assets,
        |originals| {
            render(
                plan,
                approval.target,
                palette,
                Some(Binding::Image(originals)),
            )
            .map_err(Failure::from)
        },
    )
}

pub(crate) struct Original<'a> {
    pub(crate) entry: &'a ImageEntry,
    pub(crate) svg: &'a str,
}

pub(crate) struct Originals<'a> {
    source: Original<'a>,
    fallback: Option<Original<'a>>,
}

impl<'a> Originals<'a> {
    pub(crate) fn source(&self) -> &Original<'a> {
        &self.source
    }
    pub(crate) fn fallback(&self) -> Option<&Original<'a>> {
        self.fallback.as_ref()
    }
}

/// 先核齐全部声明用途，再逐份借用原件。仅在末次核验后交付内存结果。
pub(crate) fn with_originals<'a, T: Eq, R>(
    build_id: &str,
    image: &'a StaticImage,
    target: T,
    approval: &Approval<'_, T>,
    assets: &'a impl Assets<T>,
    prepare: impl FnOnce(Originals<'_>) -> Result<R, Failure>,
) -> Result<R, Failure> {
    let selection = Selection {
        kind: "image",
        resources: &image.resources,
        source: &image.source,
        fallback: image.fallback.as_ref(),
    };
    with_selected(build_id, selection, target, approval, assets, prepare)
}

pub(crate) fn with_icon<'a, T: Eq, R>(
    build_id: &str,
    icon: &'a StaticIcon,
    target: T,
    approval: &Approval<'_, T>,
    assets: &'a impl Assets<T>,
    prepare: impl FnOnce(Originals<'_>) -> Result<R, Failure>,
) -> Result<R, Failure> {
    let selection = Selection {
        kind: "icon",
        resources: &icon.resources,
        source: &icon.source,
        fallback: None,
    };
    with_selected(build_id, selection, target, approval, assets, prepare)
}

fn with_selected<'a, T: Eq, R>(
    build_id: &str,
    image: Selection<'a>,
    target: T,
    approval: &Approval<'_, T>,
    assets: &'a impl Assets<T>,
    prepare: impl FnOnce(Originals<'_>) -> Result<R, Failure>,
) -> Result<R, Failure> {
    if approval.target != target
        || approval.build_id != build_id
        || !(1..=(1_u64 << 53) - 1).contains(&approval.generation)
        || !valid_digest(approval.archive_sha256)
    {
        return Err(unavailable());
    }
    let source = selected(&image, image.source, &approval.source)?;
    let fallback = match (image.fallback, &approval.fallback) {
        (Some(site), Some(member)) => Some((site, member, selected(&image, site, member)?)),
        (None, None) => None,
        _ => return Err(unavailable()),
    };
    let check = || {
        if assets.current().as_ref() != Some(approval)
            || assets.archive_sha256() != approval.archive_sha256
        {
            return Err(unavailable());
        }
        Ok(())
    };
    let read = |site: &ImageUse, member: &Member<'_>, entry: &'a ImageEntry| {
        check()?;
        let svg = assets.svg(approval, member).ok_or_else(unavailable)?;
        if entry.byte_length as usize != svg.len()
            || nowui_ir::digest_bytes(svg.as_bytes()).ok().as_ref() != Some(&entry.sha256)
        {
            return Err(Failure::from(Error {
                span: &site.span,
                reason: "图片材料与本次实际引用的原件不符",
            }));
        }
        Ok(Original { entry, svg })
    };
    let source = read(image.source, &approval.source, source)?;
    let fallback = fallback
        .map(|(site, member, entry)| read(site, member, entry))
        .transpose()?;
    check()?;
    let output = prepare(Originals { source, fallback })?;
    check()?;
    Ok(output)
}

/// 浏览器独立单色图标在不透明 Page.surface 上使用 boundary.base 的布局框。
/// 宽高单位为 CSS 像素，须来自实际布局，不能用原件尺寸或采样像素代替。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrowserMask {
    pub width: u32,
    pub height: u32,
}

/// 仅准备未发布的根页。宿主须为同一目标、原成员和展示框独立核准单色遮罩、
/// 公开分发、实际承载面与方向环境，无法证明时 Assets::current 必须返回 None。
/// 安装和展示仍须复核本次批准、代次与目标能力。
pub fn prepare_icon(
    plan: &CheckedPlan,
    palette: &[u8],
    frame: BrowserMask,
    approval: &Approval<'_, BrowserMask>,
    assets: &impl Assets<BrowserMask>,
) -> Result<Project, Failure> {
    let Plan::WebDocument {
        build_id, document, ..
    } = plan.plan()
    else {
        return Err(Failure::configuration("独立图标仅支持浏览器文档"));
    };
    let icon = document
        .body
        .icon
        .as_deref()
        .ok_or_else(|| Failure::configuration("页面没有独立图标"))?;
    if ![frame.width, frame.height]
        .into_iter()
        .all(|n| (1..=4096).contains(&n))
    {
        return Err(Failure::configuration(
            "浏览器图标的展示宽高须在 1 至 4096 之间",
        ));
    }
    with_icon(build_id, icon, frame, approval, assets, |originals| {
        render(
            plan,
            Target::Browser,
            palette,
            Some(Binding::Icon(frame, originals)),
        )
        .map_err(Failure::from)
    })
}
