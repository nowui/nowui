//! 受信工具为一个 Browser 构建准备公开静态插图。工程清单不能签发许可。
use super::{Binding, CheckedPlan, Plan, Project, Target, render};
use crate::{Failure, valid_digest};
use nowui_ir::client::{ImageUse, StaticImage};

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

/// 一次批准覆盖原构建的全部展示用途。撤回后重新批准须换代。
#[derive(PartialEq, Eq)]
pub struct Approval<'a> {
    pub generation: u64,
    pub build_id: &'a str,
    pub archive_sha256: &'a str,
    pub source: Member<'a>,
    pub fallback: Option<Member<'a>>,
}

/// 只能接入已核实归档、目标、渠道和分发许可的安装宿主。
/// 仅限允许公开独立打开的静态自足 SVG，禁止脚本、外部引用和私人内容。
/// 宿主在读取时须原子复核同一批准及成员，不能按工程路径查找或执行文件。
pub trait BrowserAssets {
    fn archive_sha256(&self) -> &str;
    fn current(&self) -> Option<Approval<'_>>;
    fn svg(&self, approval: &Approval<'_>, member: &Member<'_>) -> Option<&str>;
}

fn unavailable() -> Failure {
    Failure::configuration("静态图片的公开分发许可、安装或原件不符")
}

fn selected(image: &StaticImage, usage: &ImageUse, member: &Member<'_>) -> bool {
    // 清单按源码排序，回退属性可以出现在主图之前。
    image.resources.entries.iter().any(|entry| {
        usage.name == entry.name
            && entry.name == member.name
            && entry.file == member.file
            && entry.file.ends_with(".svg")
            && entry.sha256 == member.sha256
            && entry.width == member.width
            && entry.height == member.height
            && entry.directional == member.directional
    })
}

/// 只准备未发布的工程。安装端实际投用时仍须核对原批准及当前代次。
pub fn prepare(
    plan: &CheckedPlan,
    palette: &[u8],
    approval: &Approval<'_>,
    assets: &impl BrowserAssets,
) -> Result<Project, Failure> {
    let Plan::WebDocument {
        build_id, document, ..
    } = plan.plan()
    else {
        return Err(Failure::configuration("Browser 静态图片要求 Web 计划"));
    };
    let image = document
        .body
        .image
        .as_deref()
        .ok_or_else(|| Failure::configuration("页面没有静态图片"))?;
    if approval.build_id != build_id
        || approval.generation == 0
        || !valid_digest(approval.archive_sha256)
    {
        return Err(unavailable());
    }
    if !selected(image, &image.source, &approval.source) {
        return Err(unavailable());
    }
    match (&image.fallback, &approval.fallback) {
        (Some(site), Some(member)) if selected(image, site, member) => (),
        (None, None) => (),
        _ => return Err(unavailable()),
    }
    let check = || {
        if assets.current().as_ref() != Some(approval)
            || assets.archive_sha256() != approval.archive_sha256
        {
            return Err(unavailable());
        }
        Ok(())
    };
    let read = |member: &Member<'_>| {
        check()?;
        assets.svg(approval, member).ok_or_else(unavailable)
    };
    let binding = Binding::Image {
        source: read(&approval.source)?,
        fallback: approval.fallback.as_ref().map(read).transpose()?,
    };
    check()?;
    let project = render(plan, Target::Browser, palette, Some(binding))?;
    check()?;
    Ok(project)
}
