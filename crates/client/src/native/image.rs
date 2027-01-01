//! 原计划的展示事实。原文件仅参与精确比对，不是读取路径或安装批准。

#[derive(Debug, PartialEq, Eq)]
pub struct Image<S = String> {
    pub reference: u32,
    pub source: ImageMember<S>,
    pub fallback: Option<ImageMember<S>>,
    pub width: ImageSize,
    pub height: ImageSize,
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
