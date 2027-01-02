//! 原计划的展示事实。原文件仅参与精确比对，不是读取路径或安装批准。

use super::{Failure, Installation, Reason, Target, View, update::Refusal};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::num::NonZeroU64;

#[derive(Debug, PartialEq, Eq)]
pub struct Image<S = String> {
    pub reference: u32,
    pub source: ImageMember<S>,
    pub fallback: Option<ImageMember<S>>,
    pub width: ImageSize,
    pub height: ImageSize,
    pub access: ImageAccess<S>,
}

/// 独立图标仅声明具名原件与辅助含义。固有尺寸不决定布局，方向性不授予着色许可。
#[derive(Debug, PartialEq, Eq)]
pub struct Icon<S = String> {
    pub reference: u32,
    pub source: ImageMember<S>,
    pub access: ImageAccess<S>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ImageMember<S = String> {
    pub reference: u32,
    pub name: S,
    pub file: S,
    pub width: u64,
    pub height: u64,
    pub directional: bool,
    pub byte_length: u32,
    pub sha256: [u8; 32],
}

#[derive(Debug, PartialEq, Eq)]
pub struct ImageSize {
    pub reference: u32,
    pub value: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ImageAccess<S = String> {
    Decorative { reference: u32 },
    Label { reference: u32, value: S },
}

/// 仅在受信记录中固定。撤回后再批必须换号，即便原包未变。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pin {
    pub archive_sha256: [u8; 32],
    pub approval: NonZeroU64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    Source,
    Fallback,
}

/// 受信安装独立批准的用途。普通图像不授权掩码或图标方向变换。
#[derive(Debug, PartialEq, Eq)]
pub enum Usage<'a> {
    Image(Image<&'a str>),
    /// 只允许独立单色图标以本主题 boundary.base 在不透明 Page.surface 上绘制。
    /// 宿主仍需逐窗核实当前主题、实际承载面、对比度和方向。缺证时不得改画原色。
    MonochromeBoundary(Icon<&'a str>),
}

/// 目标布局与采样已核实的一次解码预留，含回退时取较高成本。
/// 图标的展示框须由宿主独立确认，不得从目录固有尺寸推定。
/// 换图须先归还，实际窗口若同时借用，仍须向宿主另取总量许可。
#[derive(Debug, PartialEq, Eq)]
pub struct Decode {
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub row_bytes: u64,
    pub scratch_bytes: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Budget {
    pub original_bytes: u64,
    pub source_pixels: u64,
    pub decoded_bytes: u64,
    pub scratch_bytes: u64,
    pub peak_bytes: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Approval<'a> {
    pub target: Target,
    pub build_id: &'a str,
    pub manifest_sha256: [u8; 32],
    pub installation: NonZeroU64,
    pub pin: Pin,
    pub usage: Usage<'a>,
    pub decode: Decode,
    pub budget: Budget,
}

/// 仅供受信宿主。current 须按安装域、渠道、目标、离线格式及实际实现核准
/// 整个展示用途和各槽原成员，不能从候选填批准。未确认返回 Unknown。
/// original 必须在取件时原子核对 expected 与具名索引，禁止按页内路径寻址。
/// 借用期间保持不可变，批准和实际原包须持续有效至宿主原子提交或交付。
pub trait Images {
    fn current(&self) -> Result<Approval<'_>, Refusal>;
    fn archive_sha256(&self) -> Result<[u8; 32], Refusal>;
    fn original(&self, expected: &Approval<'_>, slot: Slot) -> Result<&[u8], Refusal>;
}

impl Approval<'_> {
    fn fits(&self, source: &ImageMember<&str>, fallback: Option<&ImageMember<&str>>) -> bool {
        let b = &self.budget;
        let mut bytes = b.original_bytes;
        let mut pixels = b.source_pixels;
        for m in std::iter::once(source).chain(fallback) {
            if u64::from(m.byte_length) > bytes || m.width > pixels / m.height {
                return false;
            }
            bytes -= u64::from(m.byte_length);
            pixels -= m.width * m.height;
        }
        let d = &self.decode;
        let width = u64::from(d.pixel_width);
        let height = u64::from(d.pixel_height);
        // 首批按 RGBA8 核独立绘制暂存和实际行跨度，不把页块暂存当作解码预算。
        width > 0
            && height > 0
            && d.row_bytes >= width * 4
            && d.row_bytes <= b.decoded_bytes / height
            && d.scratch_bytes <= b.scratch_bytes
            && width * 4 <= d.scratch_bytes / height
            && b.peak_bytes
                .checked_sub(d.scratch_bytes)
                .is_some_and(|n| d.row_bytes <= n / height)
    }
}

impl View<'_> {
    pub(super) fn check_image(
        &self,
        current: &Installation<'_>,
        pinned: Option<Pin>,
    ) -> Result<Pin, Failure> {
        let fail = |reference, reason| Failure {
            reason,
            page: 0,
            reference: Some(reference),
        };
        let refused = |reference, issue| {
            fail(
                reference,
                match issue {
                    Refusal::Ineligible => Reason::Installation,
                    Refusal::Unknown => Reason::Unavailable,
                },
            )
        };
        let (reference, source, fallback) = match self {
            Self::Image(i) | Self::Stack { image: i, .. } => {
                (i.reference, &i.source, i.fallback.as_ref())
            }
            Self::Icon(i) => (i.reference, &i.source, None),
            _ => {
                return Err(Failure {
                    reason: Reason::Installation,
                    page: 0,
                    reference: None,
                });
            }
        };
        let denied = |issue| refused(reference, issue);
        let images = current.images.ok_or_else(|| denied(Refusal::Ineligible))?;
        let expected = images.current().map_err(denied)?;
        if expected.target != current.host.target
            || expected.build_id != current.build_id
            || expected.manifest_sha256 != current.manifest_sha256
            || expected.installation != current.generation
            || pinned.is_some_and(|pin| pin != expected.pin)
        {
            return Err(denied(Refusal::Ineligible));
        }
        // 只有批准的用途和原引用全部匹配后才能取件。相同原件不能跨用途借用。
        let (approved_source, approved_fallback, exact) = match (self, &expected.usage) {
            (Self::Image(i) | Self::Stack { image: i, .. }, Usage::Image(a)) => {
                (&a.source, a.fallback.as_ref(), i.as_ref() == a)
            }
            (Self::Icon(i), Usage::MonochromeBoundary(a)) => (&a.source, None, i.as_ref() == a),
            _ => return Err(denied(Refusal::Ineligible)),
        };
        if !exact {
            let site = if source != approved_source {
                source.reference
            } else if fallback != approved_fallback {
                fallback.map_or(reference, |m| m.reference)
            } else {
                reference
            };
            return Err(fail(site, Reason::Installation));
        }
        if !expected.fits(source, fallback) {
            return Err(fail(reference, Reason::Budget));
        }
        let check = || {
            if images.archive_sha256().map_err(denied)? != expected.pin.archive_sha256
                || images.current().map_err(denied)? != expected
            {
                return Err(denied(Refusal::Ineligible));
            }
            Ok(())
        };
        check()?;
        let read = |slot, member: &ImageMember<&str>| {
            let bytes = images
                .original(&expected, slot)
                .map_err(|issue| refused(member.reference, issue))?;
            if bytes.len() != member.byte_length as usize
                || Sha256::digest(bytes)[..] != member.sha256
            {
                return Err(fail(member.reference, Reason::Digest));
            }
            check()
        };
        read(Slot::Source, source)?;
        if let Some(member) = fallback {
            read(Slot::Fallback, member)?;
        }
        Ok(expected.pin)
    }
}
