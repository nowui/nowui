//! 从实际导入到应用选择。这里只说明编译输入和选择关系，不授予客户端权限。
use super::SourceSpan;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assembly {
    pub project: Package,
    pub application: Application,
    pub modules: Vec<Package>,
    pub imports: Vec<ImportSite>,
    pub groups: Vec<OperationGroup>,
    /// 实际解析的 @nowui/api 版本和公开类型声明摘要。
    pub sdk_version: String,
    pub sdk_abi: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Package {
    pub id: String,
    pub name: String,
    pub version: String,
    /// 相对应用 tsconfig 所在目录的 package.json 路径。
    pub manifest: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Application {
    pub id: String,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportSite {
    pub consumer_id: String,
    pub provider_id: String,
    pub specifier: String,
    pub target: String,
    pub reexport: bool,
    pub span: SourceSpan,
}

/// 从根操作到最终查询或写入的一次同步转调。私有函数没有独立永久身份。
/// 位置描述原输入如何传递，不能作为独立入口或权限依据。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceCall {
    pub service_id: Option<String>,
    pub module_id: String,
    pub name: String,
    pub declaration: SourceSpan,
    pub call: SourceSpan,
    pub argument: SourceSpan,
    pub parameter: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationGroup {
    pub module_id: String,
    pub name: String,
    pub span: SourceSpan,
    /// 没有选择位置表示本次只看到了声明。
    pub selected_at: Option<SourceSpan>,
    pub members: Vec<GroupMember>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupMember {
    pub id: String,
    pub name: String,
    pub span: SourceSpan,
    pub declaration: SourceSpan,
}
