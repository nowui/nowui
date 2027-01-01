//! 受信后台工作。只合并同域、同用途版本、同成本下完全相同的记录引用。
//! 不合并口令计算，不签发登录结果。原项的授权及持久化仍由宿主独立核对。
use super::{
    Arc, Credential, Error, Passwords, RecordVersion, Result, Scope, Semaphore, Verified,
    Zeroizing, secret,
};
use crate::{BatchExecutor, BatchLimits, Rejection};
use std::collections::HashMap;
use uuid::Uuid;

pub(super) struct Migration {
    slots: Arc<Semaphore>,
    batches: BatchExecutor,
}

pub struct BatchCheck {
    expected: RecordVersion,
    input: Zeroizing<Vec<u8>>,
}

impl BatchCheck {
    pub fn new(expected: RecordVersion, input: Vec<u8>) -> Result<Self> {
        Ok(Self {
            expected,
            input: secret(input)?,
        })
    }
}

// 仅供框架计量，BatchCheck 不提供读取输入的接口。
struct Pending(BatchCheck);
impl AsRef<[u8]> for Pending {
    fn as_ref(&self) -> &[u8] {
        &self.0.input
    }
}

impl Passwords {
    /// 从已有总槽位中保留在线容量。一个批次依原序逐份计算，最多占一个工作区。
    pub fn with_migration(
        mut self,
        online_reserved: u16,
        max_items: usize,
        max_bytes: usize,
    ) -> Result<Self> {
        let total = self.slots.available_permits();
        let online = usize::from(online_reserved);
        if self.migration.is_some()
            || online == 0
            || online >= total
            || max_bytes > crate::api::MAX_REQUEST_BYTES
        {
            return Err(Error::InvalidInput);
        }
        let slots = total - online;
        let batches = BatchExecutor::new(BatchLimits {
            max_items,
            max_bytes,
            max_concurrent_batches: slots,
            max_in_flight_bytes: slots.checked_mul(max_bytes).ok_or(Error::InvalidInput)?,
        })
        .map_err(|_| Error::InvalidInput)?;
        self.migration = Some(Migration {
            slots: Arc::new(Semaphore::new(slots)),
            batches,
        });
        Ok(self)
    }

    pub(super) fn migration_permit(&self) -> Result<Arc<tokio::sync::OwnedSemaphorePermit>> {
        let migration = self.migration.as_ref().ok_or(Error::Unavailable)?;
        let permit = Arc::new(
            migration
                .slots
                .clone()
                .try_acquire_owned()
                .map_err(|_| self.meter.migration_busy())?,
        );
        Ok(permit)
    }

    async fn resolve_batch(
        &self,
        scope: Scope,
        items: &[Pending],
        mut resolve: impl AsyncFnMut(&[RecordVersion]) -> Result<Vec<Credential>>,
    ) -> Result<HashMap<Uuid, Credential>> {
        let mut seen = HashMap::new();
        let mut groups = [Vec::new(), Vec::new()];
        for Pending(check) in items {
            let v = check.expected;
            if v.identity.scope != scope || !self.accepts_record(v) {
                return Err(Error::Rejected);
            }
            if let Some(previous) = seen.insert(v.generation, v) {
                if previous != v {
                    return Err(Error::Rejected);
                }
            } else {
                groups[usize::from(v.cost != self.current)].push(v);
            }
        }
        let mut loaded = HashMap::new();
        for refs in groups.into_iter().filter(|v| !v.is_empty()) {
            let cost = refs[0].cost;
            self.meter.resolution(refs.len());
            for record in resolve(&refs).await? {
                let v = record.record_version().ok_or(Error::Rejected)?;
                if v.cost != cost || seen.remove(&v.generation) != Some(v) {
                    return Err(Error::Rejected);
                }
                loaded.insert(v.generation, record);
            }
        }
        Ok(loaded)
    }

    /// 只接收已获准的原项。回调按独立受理依据装入记录，返回前释放连接。
    /// 缺行走占位验证。重复或未请求的返回使整批失败。逐项结果与输入位置一一对应。
    pub async fn verify_batch(
        &self,
        scope: Scope,
        checks: Vec<BatchCheck>,
        resolve: impl AsyncFnMut(&[RecordVersion]) -> Result<Vec<Credential>>,
    ) -> Result<Vec<Result<Verified>>> {
        let migration = self.migration.as_ref().ok_or(Error::Unavailable)?;
        let permit = self.migration_permit()?;
        let pending: Vec<_> = checks.into_iter().map(Pending).collect();
        let execute = async {
            let records = migration
                .batches
                .run(&pending, |items| self.resolve_batch(scope, items, resolve))
                .await
                .map_err(|e| match e {
                    Rejection::TooManyItems | Rejection::TooManyBytes => Error::InvalidInput,
                    _ => Error::Unavailable,
                })??;
            let mut results = Vec::with_capacity(pending.len());
            for Pending(check) in pending {
                let v = check.expected;
                let stored = records.get(&v.generation).map(|c| (c, v.revision));
                let result = self
                    .verify_one(scope, stored, check.input, Some(permit.clone()))
                    .await;
                match result {
                    Ok(_) | Err(Error::Rejected) => results.push(result),
                    Err(e) => return Err(e),
                }
            }
            Ok(results)
        };
        tokio::time::timeout(self.deadline, execute)
            .await
            .map_err(|_| self.meter.batch_timeout())?
    }
}
