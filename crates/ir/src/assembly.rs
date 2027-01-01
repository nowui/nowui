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
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "service_lock"
    )]
    pub lock: Option<Box<ServiceLock>>,
}

// 未转交锁时省略该项。显式 null 不能冒充未声明。
fn service_lock<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> Result<Option<Box<ServiceLock>>, D::Error> {
    Box::deserialize(de).map(Some)
}

/// 仅记录根操作将已锁参数直接传给服务的绑定。实际获锁由执行端证明。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceLock {
    pub lock_id: String,
    pub slot: String,
    /// 根调用的完整第二实参，如 locked.groups。
    pub argument: SourceSpan,
    /// 服务第二形参名及其类型中 typeof 引用的锁标识符。
    pub parameter: SourceSpan,
    pub type_span: SourceSpan,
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

impl Assembly {
    /// 选用顺序由应用中的实际引用决定，不能按模块或集合的声明顺序推断。
    pub fn invalid_group_span(&self) -> Option<&SourceSpan> {
        let app = &self.application.span;
        if app.file != "src/main.ts" || app.start >= app.end {
            return Some(app);
        }
        let mut ranges = Vec::new();
        for group in &self.groups {
            if let Some(site) = &group.selected_at {
                if site.file != app.file
                    || site.start <= app.start
                    || site.start >= site.end
                    || site.end >= app.end
                {
                    return Some(site);
                }
                ranges.push((site, site.end));
            }
            let declaration = &group.span;
            if declaration.file.is_empty()
                || declaration.file == app.file
                || declaration.start >= declaration.end
            {
                return Some(declaration);
            }
            // 集合成员必须在该集合的数组里。原操作本身可以声明在其他文件。
            let mut end = declaration.end;
            for member in &group.members {
                let site = &member.span;
                if site.file != declaration.file || site.start < end || site.start >= site.end {
                    return Some(site);
                }
                end = site.end;
            }
            ranges.push((declaration, end));
        }
        ranges.sort_unstable_by_key(|(site, _)| (&site.file, site.start));
        for pair in ranges.windows(2) {
            let (previous, end) = pair[0];
            let (next, _) = pair[1];
            if previous.file == next.file && end > next.start {
                return Some(next);
            }
        }
        None
    }
}
