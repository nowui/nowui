use std::fmt;
use std::sync::{Arc, Mutex};

/// 单批上限与所有在途批次共享的上限。字节数仅统计输入项的编码内容。
#[derive(Clone, Copy, Debug)]
pub struct BatchLimits {
    pub max_items: usize,
    pub max_bytes: usize,
    pub max_concurrent_batches: usize,
    pub max_in_flight_bytes: usize,
}

/// 前两种错误要求缩小输入。后两种表示本执行器当前没有足够的剩余额度。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Rejection {
    TooManyItems,
    TooManyBytes,
    ConcurrentBatchesFull,
    InFlightBytesFull,
}

impl fmt::Display for Rejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::TooManyItems => "单批输入项数超限",
            Self::TooManyBytes => "单批输入字节数超限",
            Self::ConcurrentBatchesFull => "并发批次已满",
            Self::InFlightBytesFull => "在途输入字节额度不足",
        })
    }
}

impl std::error::Error for Rejection {}

/// 同一类请求共享一个实例。在线请求和后台工作可分别保留容量。
pub struct BatchExecutor {
    limits: BatchLimits,
    usage: Arc<Mutex<Usage>>,
}

#[derive(Default)]
struct Usage {
    batches: usize,
    bytes: usize,
}

impl BatchExecutor {
    pub fn new(limits: BatchLimits) -> Result<Self, &'static str> {
        if limits.max_items == 0 || limits.max_bytes == 0 || limits.max_concurrent_batches == 0 {
            return Err("单批项数、字节数和并发批次上限必须大于零");
        }
        if limits.max_bytes > limits.max_in_flight_bytes {
            return Err("在途字节额度必须能容纳一个最大批次");
        }
        Ok(Self {
            limits,
            usage: Arc::default(),
        })
    }

    #[cfg(feature = "security-openssl")]
    pub(crate) fn max_batches(&self) -> usize {
        self.limits.max_concurrent_batches
    }

    // 单个计划只能收紧请求上限。换计划或换入口均沿用原来的总额度。
    pub(crate) fn within(&self, max_bytes: usize) -> Option<Self> {
        (max_bytes > 0 && max_bytes <= self.limits.max_bytes).then(|| Self {
            limits: BatchLimits {
                max_bytes,
                ..self.limits
            },
            usage: self.usage.clone(),
        })
    }

    /// 将已校验的输入按原顺序一次交给执行方。超限立即拒绝，不排队或拆批。
    ///
    /// 外层结果只表示准入，执行方的返回值原样保留。取连接等操作应在回调中进行。
    /// 取消时丢弃整个 future。受限工作必须随它结束，不能另起脱离它的任务。
    pub async fn run<'a, T, F>(
        &self,
        items: &'a [T],
        execute: impl FnOnce(&'a [T]) -> F,
    ) -> Result<F::Output, Rejection>
    where
        T: AsRef<[u8]>,
        F: Future,
    {
        if items.len() > self.limits.max_items {
            return Err(Rejection::TooManyItems);
        }

        let mut bytes = 0;
        for item in items {
            let len = item.as_ref().len();
            if len > self.limits.max_bytes - bytes {
                return Err(Rejection::TooManyBytes);
            }
            bytes += len;
        }

        let _reservation = self.reserve(bytes)?;
        Ok(execute(items).await)
    }

    // 两项额度一起检查和扣减。临界区内不执行回调，也不等待 I/O。
    pub(crate) fn reserve(&self, bytes: usize) -> Result<Reservation<'_>, Rejection> {
        if bytes > self.limits.max_bytes {
            return Err(Rejection::TooManyBytes);
        }
        let mut usage = self.usage.lock().expect("批次额度锁异常");
        if usage.batches == self.limits.max_concurrent_batches {
            return Err(Rejection::ConcurrentBatchesFull);
        }
        if bytes > self.limits.max_in_flight_bytes - usage.bytes {
            return Err(Rejection::InFlightBytesFull);
        }
        usage.batches += 1;
        usage.bytes += bytes;
        Ok(Reservation {
            executor: self,
            bytes,
        })
    }
}

pub(crate) struct Reservation<'a> {
    executor: &'a BatchExecutor,
    bytes: usize,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        let mut usage = self.executor.usage.lock().expect("批次额度锁异常");
        usage.batches -= 1;
        usage.bytes -= self.bytes;
    }
}
