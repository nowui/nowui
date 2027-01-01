//! NowUI 服务端运行时。一个执行器管理同一类工作在当前进程内的额度。

mod batch;

pub use batch::{BatchExecutor, BatchLimits, Rejection};

pub mod api;

#[cfg(feature = "security-openssl")]
pub(crate) mod security;
