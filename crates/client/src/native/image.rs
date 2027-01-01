//! 原计划的展示事实。原文件仅参与精确比对，不是读取路径或安装批准。

use super::{Failure, Installation, Reason, Target, update::Refusal};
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

/// 本次安装为两槽中成本较高的一次解码预留的真实像素与字节。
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
    pub image: Image<&'a str>,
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
    fn fits(&self) -> bool {
        let b = &self.budget;
        let mut bytes = b.original_bytes;
        let mut pixels = b.source_pixels;
        for m in std::iter::once(&self.image.source).chain(&self.image.fallback) {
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

impl Image<&str> {
    pub(super) fn check(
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
        let denied = |issue| refused(self.reference, issue);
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
        if expected.image != *self {
            let site = if expected.image.source != self.source {
                self.source.reference
            } else if expected.image.fallback != self.fallback {
                self.fallback
                    .as_ref()
                    .map_or(self.reference, |m| m.reference)
            } else {
                self.reference
            };
            return Err(fail(site, Reason::Installation));
        }
        if !expected.fits() {
            return Err(fail(self.reference, Reason::Budget));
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
        read(Slot::Source, &self.source)?;
        if let Some(member) = &self.fallback {
            read(Slot::Fallback, member)?;
        }
        Ok(expected.pin)
    }
}
