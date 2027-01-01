//! 仅由运行时在核准用途和密钥代次后调用。业务代码不接触密钥或提供方。
#![cfg_attr(not(test), allow(dead_code, reason = "待运行时用途授权层接入"))]

pub(crate) mod provider;
pub mod redaction;
pub mod transport;

#[cfg(test)]
mod tests;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Unavailable,
    InvalidInput,
    Rejected,
}

type Result<T> = std::result::Result<T, Error>;

impl From<openssl::error::ErrorStack> for Error {
    fn from(_: openssl::error::ErrorStack) -> Self {
        Self::Unavailable
    }
}
