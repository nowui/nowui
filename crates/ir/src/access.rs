//! 访问例外只改变根入口的认证及操作授权要求，不授予数据范围或字段用途。
use crate::{Action, ApiPlan, SourceSpan, service_lock::source};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccessMode {
    Authenticated,
    Public,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccessException {
    pub mode: AccessMode,
    /// 根操作中 access 的字符串字面量。
    pub span: SourceSpan,
}

impl ApiPlan {
    pub fn has_access_exceptions(&self) -> bool {
        self.operations.iter().any(|op| op.access.is_some())
    }

    pub fn check_access(&self) -> Result<(), (&SourceSpan, &'static str)> {
        for op in &self.operations {
            let Some(access) = &op.access else { continue };
            let span = &access.span;
            if matches!(op.action, Action::Authentication(_)) {
                return Err((span, "认证命令不能重复声明普通访问例外"));
            }
            if matches!(op.action, Action::CollectionSave(_))
                || matches!(&op.action, Action::Delete(delete) if delete.lock.is_some())
            {
                return Err((span, "带参数锁的命令暂不支持访问例外"));
            }
            // 跨模块转调时，只有第一次调用仍在根操作中。
            let boundary = op
                .service_calls
                .first()
                .map_or(&op.execute, |hop| &hop.call);
            let owner = self
                .assembly
                .modules
                .iter()
                .find(|module| module.id == op.module_id)
                .ok_or((span, "访问例外缺少根操作所属模块"))?;
            source(owner, span)?;
            let width = match access.mode {
                AccessMode::Authenticated => r#""authenticated""#.len(),
                AccessMode::Public => r#""public""#.len(),
            };
            if span.file != op.span.file
                || span.file != boundary.file
                || op.span.start >= op.span.end
                || op.span.end >= span.start
                || span.end.saturating_sub(span.start) < width as u32
                || span.end >= boundary.start
                || boundary.start >= boundary.end
            {
                return Err((span, "访问例外须定位到根操作声明和执行点之间的访问字面量"));
            }
        }
        Ok(())
    }
}
