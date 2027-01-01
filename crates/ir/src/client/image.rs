//! 已选图片的原始声明、展示位置和用途。方向与固有尺寸来自目录，不表示解码或许可。
use super::{Source, SourceSpan};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StaticImage {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub resource_import_span: SourceSpan,
    pub source: ImageUse,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub fallback: Option<ImageUse>,
    pub width: ImageAttribute<u64>,
    pub height: ImageAttribute<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub decorative: Option<SourceSpan>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub accessibility_label: Option<ImageAttribute<String>>,
    pub resources: ImageResources,
}

/// 独立图标。目录尺寸仅指原件，实际布局及配色由目标另核。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StaticIcon {
    pub span: SourceSpan,
    pub tag_span: SourceSpan,
    pub import_span: SourceSpan,
    pub resource_import_span: SourceSpan,
    pub source: ImageUse,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub decorative: Option<SourceSpan>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::protection::present"
    )]
    pub accessibility_label: Option<ImageAttribute<String>>,
    pub resources: ImageResources,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageUse {
    pub name: String,
    pub span: SourceSpan,
    pub attribute_span: SourceSpan,
    pub name_span: SourceSpan,
    pub member_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageAttribute<T> {
    pub value: T,
    pub span: SourceSpan,
    pub value_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImageResources {
    pub digest: String,
    pub catalog: Source,
    pub declaration: SourceSpan,
    /// 按使用位置排序。相同内容仍分别保留原成员及其语义。
    pub entries: Vec<ImageEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageEntry {
    pub name: String,
    pub kind: String,
    pub sha256: String,
    pub span: SourceSpan,
    pub declaration: SourceSpan,
    pub width: u64,
    pub height: u64,
    pub directional: bool,
    pub width_span: SourceSpan,
    pub height_span: SourceSpan,
    pub directional_span: SourceSpan,
    pub file: String,
    pub byte_length: u32,
}
