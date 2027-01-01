//! 进程启动时一次分配。宿主须把滚动升级中新旧进程同时计入峰值，
//! 并在所有进程使用同一份配额前排除未受本配置约束的连接。
use super::{Error, MAX_REQUEST_BYTES, Result, input};
use crate::{BatchExecutor, BatchLimits};
use serde::Deserialize;
use std::sync::{Arc, OnceLock};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapacityLimits {
    pub connections: u32,
    pub reserved: u32,
    pub max_replicas: u32,
    pub online: u32,
    #[serde(default = "default_bytes")]
    pub online_bytes: usize,
    pub recovery: u32,
    pub background: u32,
}

fn default_bytes() -> usize {
    MAX_REQUEST_BYTES
}

impl Default for CapacityLimits {
    // 本地单进程，一池含常驻准入连接，另留一条独立所有者连接。
    fn default() -> Self {
        Self {
            connections: 6,
            reserved: 0,
            max_replicas: 1,
            online: 2,
            online_bytes: default_bytes(),
            recovery: 1,
            background: 1,
        }
    }
}

static PROCESS: OnceLock<Capacity> = OnceLock::new();

pub(super) struct Capacity {
    slots: Arc<Semaphore>,
    pub pool_size: Option<u32>,
    pub background_size: u32,
    pub online: BatchExecutor,
    #[cfg(any(unix, feature = "security-openssl"))]
    pub recovery: BatchExecutor,
    pub background: BatchExecutor,
}

impl CapacityLimits {
    /// 必须在首次建池前调用。进程内不得重新分配已被连接或请求占用的份额。
    pub fn install(self) -> Result<()> {
        PROCESS.set(self.allocate(false)?).map_err(|_| Error::Plan)
    }

    /// 仅运行 Worker 和 Scheduler 的独立进程可选。不能借该份额打开普通业务池。
    pub fn install_background(self) -> Result<()> {
        PROCESS.set(self.allocate(true)?).map_err(|_| Error::Plan)
    }

    fn allocate(self, background_only: bool) -> Result<Capacity> {
        let share = self
            .connections
            .checked_sub(self.reserved)
            .and_then(|n| n.checked_div(self.max_replicas))
            .ok_or(Error::Plan)?;
        // 普通池同时容纳三类工作和常驻准入连接。任务池只用后台额度。
        let pool_size = [self.online, self.recovery, self.background]
            .into_iter()
            .try_fold(1u32, u32::checked_add)
            .ok_or(Error::Plan)?;
        let required = if background_only {
            self.background
        } else {
            pool_size
        };
        if self.recovery == 0 || required > share || share as usize > Semaphore::MAX_PERMITS {
            return Err(Error::Plan);
        }
        Ok(Capacity {
            slots: Arc::new(Semaphore::new(share as usize)),
            pool_size: (!background_only).then_some(pool_size),
            background_size: self.background,
            online: executor(self.online, self.online_bytes)?,
            #[cfg(any(unix, feature = "security-openssl"))]
            recovery: executor(self.recovery, MAX_REQUEST_BYTES)?,
            background: executor(self.background, MAX_REQUEST_BYTES)?,
        })
    }
}

fn executor(count: u32, max_in_flight_bytes: usize) -> Result<BatchExecutor> {
    BatchExecutor::new(BatchLimits {
        max_items: input::MAX_ITEMS,
        max_bytes: MAX_REQUEST_BYTES,
        max_concurrent_batches: count as usize,
        max_in_flight_bytes,
    })
    .map_err(|_| Error::Plan)
}

impl Capacity {
    pub fn connections(&self, count: u32) -> Result<OwnedSemaphorePermit> {
        self.slots
            .clone()
            .try_acquire_many_owned(count)
            .map_err(|_| Error::Busy)
    }
}

pub(super) fn process() -> &'static Capacity {
    PROCESS.get_or_init(|| {
        CapacityLimits::default()
            .allocate(false)
            .expect("本地容量配置无效")
    })
}

// 这些入口只接收已解析且有界的技术参数。只读工作超过总时限可安全停止。
pub(super) fn admit(
    executor: &BatchExecutor,
    bytes: usize,
) -> Result<crate::batch::Reservation<'_>> {
    executor.reserve(bytes).map_err(|reason| match reason {
        crate::Rejection::TooManyItems | crate::Rejection::TooManyBytes => Error::Limit,
        _ => Error::Busy,
    })
}

pub(super) const WORK_LIMIT: std::time::Duration = std::time::Duration::from_secs(8);

pub(super) async fn read<T>(work: impl Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(WORK_LIMIT, work)
        .await
        .map_err(|_| Error::Busy)?
}

// 一个截止覆盖首次准入后的全部等待。提交已发出后，超时不能推断事务已回滚。
pub(super) struct Deadline {
    end: tokio::time::Instant,
    dispatched: bool,
}

impl Deadline {
    pub fn dispatch(&mut self) -> Result<()> {
        if tokio::time::Instant::now() >= self.end {
            return Err(Error::Busy);
        }
        self.dispatched = true;
        Ok(())
    }

    pub async fn run<T>(work: impl AsyncFnOnce(&mut Self) -> Result<T>) -> Result<T> {
        Self::run_until(None, work).await
    }

    pub async fn run_until<T>(
        stop: Option<tokio::time::Instant>,
        work: impl AsyncFnOnce(&mut Self) -> Result<T>,
    ) -> Result<T> {
        let end = tokio::time::Instant::now() + WORK_LIMIT;
        let mut deadline = Self {
            end: stop.map_or(end, |limit| limit.min(end)),
            dispatched: false,
        };
        match tokio::time::timeout_at(deadline.end, work(&mut deadline)).await {
            Ok(result) => result,
            Err(_) if deadline.dispatched => Err(Error::CommitUnknown),
            Err(_) => Err(Error::Busy),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_process_cannot_open_a_full_pool() {
        let limits = CapacityLimits {
            connections: 6,
            reserved: 2,
            max_replicas: 2,
            ..CapacityLimits::default()
        };
        assert!(limits.allocate(false).is_err());
        let budget = limits.allocate(true).unwrap();
        assert_eq!(budget.pool_size, None);
        assert_eq!(budget.background_size, 1);
        let _tasks = budget.connections(budget.background_size).unwrap();
        let _owner = budget.connections(1).unwrap();
        assert_eq!(budget.connections(1).unwrap_err(), Error::Busy);
        assert!(
            CapacityLimits {
                background: 3,
                ..limits
            }
            .allocate(true)
            .is_err()
        );
    }

    #[test]
    fn reserve_pools_and_drivers_at_peak() {
        let limits = CapacityLimits {
            connections: 80,
            reserved: 20,
            max_replicas: 5,
            ..CapacityLimits::default()
        };
        let budget = limits.allocate(false).unwrap();
        let pool = budget.connections(budget.pool_size.unwrap()).unwrap();
        let _second = budget.connections(budget.pool_size.unwrap()).unwrap();
        let _owners = budget.connections(2).unwrap();
        assert_eq!(budget.connections(1).unwrap_err(), Error::Busy);
        drop(pool);
        assert!(budget.connections(5).is_ok());
        assert!(
            CapacityLimits {
                max_replicas: 0,
                ..limits
            }
            .allocate(false)
            .is_err()
        );
        assert!(
            CapacityLimits {
                reserved: 81,
                ..limits
            }
            .allocate(false)
            .is_err()
        );
        assert!(
            CapacityLimits {
                recovery: 0,
                ..limits
            }
            .allocate(false)
            .is_err()
        );
        assert!(
            CapacityLimits {
                online: u32::MAX,
                ..limits
            }
            .allocate(false)
            .is_err()
        );
        assert!(
            CapacityLimits {
                background: 9,
                ..limits
            }
            .allocate(false)
            .is_err()
        );
    }

    #[test]
    fn plans_share_online_capacity_and_leave_room_for_other_work() {
        let limits = CapacityLimits::default().allocate(false).unwrap();
        let small = limits.online.within(8).unwrap();
        let large = limits.online.within(MAX_REQUEST_BYTES).unwrap();
        assert_eq!(admit(&small, 9).err(), Some(Error::Limit));
        let first = admit(&small, 8).unwrap();
        assert_eq!(admit(&large, MAX_REQUEST_BYTES).err(), Some(Error::Busy));
        let _second = admit(&large, MAX_REQUEST_BYTES - 8).unwrap();
        assert_eq!(admit(&large, 1).err(), Some(Error::Busy));
        let _maintenance = admit(&limits.background, 1).unwrap();
        #[cfg(any(unix, feature = "security-openssl"))]
        let _lookup = admit(&limits.recovery, 1).unwrap();
        drop(first);
        assert!(admit(&small, 8).is_ok());
    }
}
