use super::{SourceSpan, StateText};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Show {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub initial: String,
    pub initial_span: SourceSpan,
    pub binding_span: SourceSpan,
    pub setter_span: SourceSpan,
    pub hook_span: SourceSpan,
    pub query: ShowQuery,
    pub update: ShowUpdate,
    pub text: StateText,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShowQuery<I = ShowInput> {
    pub provider_application_id: String,
    /// 提供方 API 的构建，同一消费工程的端计划另有自己的 buildId。
    pub build_id: String,
    pub candidate_id: String,
    pub operation_id: String,
    pub name: String,
    pub span: SourceSpan,
    pub request_span: SourceSpan,
    pub operation_span: SourceSpan,
    pub request_import: ShowImport,
    pub operation_import: ShowImport,
    pub await_span: SourceSpan,
    pub result_span: SourceSpan,
    pub input: I,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShowImport {
    pub import_span: SourceSpan,
    pub binding_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShowInput {
    pub name: String,
    pub span: SourceSpan,
    pub name_span: SourceSpan,
    /// 只允许源码中可公开的静态 UUID，不能作为调用身份。
    pub value: String,
    pub value_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShowUpdate {
    pub span: SourceSpan,
    pub setter_span: SourceSpan,
    pub expression_span: SourceSpan,
    pub receiver_span: SourceSpan,
    pub object: String,
    pub object_span: SourceSpan,
    pub field: String,
    pub field_span: SourceSpan,
    pub kind: ShowField,
    pub fallback: String,
    pub fallback_span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShowField {
    Uuid,
    Text,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShowList {
    pub span: SourceSpan,
    pub import_span: SourceSpan,
    pub setter_span: SourceSpan,
    pub hook_span: SourceSpan,
    pub query: ShowQuery<DefaultPage>,
    pub update: ListUpdate,
    pub list: super::StaticList,
}

/// 请求使用原合同的分页默认值，源码只传空对象。
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DefaultPage {
    pub span: SourceSpan,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListUpdate {
    pub span: SourceSpan,
    pub setter_span: SourceSpan,
    pub argument_span: SourceSpan,
    pub receiver_span: SourceSpan,
    pub member_span: SourceSpan,
}
