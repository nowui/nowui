//! 仅供可信 Rust 宿主使用。进程内临时密钥不适用于持久化数据或跨进程恢复。
#![forbid(unsafe_code)]

pub mod authentication;
pub mod fields;
mod keys;
pub mod lookup;
mod provider;
pub mod redaction;
pub mod transport;

pub use keys::{EphemeralKeys, Protected, Signature};

use std::num::NonZeroU64;
use uuid::Uuid;

#[cfg(test)]
mod lifecycle;
#[cfg(test)]
mod tests;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Unavailable,
    InvalidInput,
    Rejected,
}

pub type Result<T> = std::result::Result<T, Error>;

impl From<openssl::error::ErrorStack> for Error {
    fn from(_: openssl::error::ErrorStack) -> Self {
        Self::Unavailable
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Purpose {
    Field,
    Lookup,
    Signing,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct Scope {
    pub environment: Uuid,
    pub domain: Uuid,
    pub purpose: Purpose,
}

/// 由宿主按可信资源记录构造。读取时不能从待验证内容反推归属。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Resource {
    pub scope: Scope,
    pub owner: Uuid,
    pub object: Uuid,
    pub field: Uuid,
    pub version: NonZeroU64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Usage {
    Index(lookup::Binding),
    Lookup(lookup::Request),
    Recheck(lookup::Request),
    Encrypt,
    Decrypt,
    /// 仅在受控存储内按原字段修订换代，不授予原文读取或业务写入。
    Reprotect,
    /// 只允许重建原列的查找依据。两代索引仍须分别核准。
    Reindex,
    ProtectInput {
        build_id: [u8; 64],
        operation: Uuid,
    },
    Mask {
        build_id: [u8; 64],
        operation: Uuid,
        rule: fields::PhoneRule,
    },
    Sign,
    Verify,
}

/// 宿主按当前身份和授权修订逐次裁决。代次本身不授予任何权限。
pub trait Authority {
    fn authorize(
        &self,
        subject: Uuid,
        usage: Usage,
        resource: &Resource,
        generation: Uuid,
    ) -> Result<()>;

    /// 在任何候选行之前核准本次精确查询。空集合也不能绕过用途授权。
    fn authorize_lookup(
        &self,
        _subject: Uuid,
        _request: &lookup::Request,
        _generation: Uuid,
    ) -> Result<()> {
        Err(Error::Rejected)
    }

    /// 仅在已核清存量、恢复点和回退依赖后允许移除旧代次。
    fn authorize_retirement(&self, _scope: Scope, _generation: Uuid) -> Result<()> {
        Err(Error::Rejected)
    }
}
