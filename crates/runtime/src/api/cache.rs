//! 显式获准的单表主键集合。每个分区只绑定一份不可变的行列授权及其装配。
//! 普通 Api::execute 不使用缓存。没有可信版本下限时应走普通权威读取。
mod partition;

use super::{
    Api, Error, Grant, MAX_REQUEST_BYTES, Outcome, Result, Trace, bounded, capacity, model, output,
};
use nowui_ir::Action;
use partition::Partition;
use serde::Serialize;
use std::{
    num::NonZeroUsize,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;
use uuid::Uuid;

/// 同一个宿主的全部分区共用。条目约束驻留数量，字节约束仍在使用的编码内容。
#[derive(Clone)]
pub struct Budget {
    entries: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
}

impl Budget {
    pub fn new(entries: NonZeroUsize, bytes: NonZeroUsize) -> Result<Self> {
        let limit = Semaphore::MAX_PERMITS.min(u32::MAX as usize);
        if entries.get() > limit || bytes.get() > limit {
            return Err(Error::Plan);
        }
        Ok(Self {
            entries: Arc::new(Semaphore::new(entries.get())),
            bytes: Arc::new(Semaphore::new(bytes.get())),
        })
    }
}

/// 受信宿主按实际目标、构建、根操作、投影、主体、任职、语言和授权修订唯一分配 scope。
/// 同一 scope 不得改变适用权限，不得复用失效的安装。expires 是所有授权的最早截止。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Policy {
    pub scope: Uuid,
    pub expires: Instant,
    pub entries: NonZeroUsize,
    pub max_age: Duration,
    /// 仅在有权确认不存在时允许短时保存缺项。
    pub negative_age: Option<Duration>,
}

/// 每次用独立受信来源核实本次资格和数据下限。断档或无法验证时返回 None。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Snapshot {
    pub policy: Policy,
    pub generation: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    distinct: usize,
    eligible: usize,
    hits: usize,
    negative_hits: usize,
    shared: usize,
    loaded: usize,
    filled: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    loaded_rows: Option<usize>,
}

pub struct KeyCache {
    api: Arc<Api>,
    grant: Grant,
    policy: Policy,
    partition: Partition,
}

impl KeyCache {
    /// 在当前部署刷新准入后绑定。不同读取范围即使键相同也不共用索引或加载。
    pub fn bind(
        api: Arc<Api>,
        grant: Grant,
        target_digest: &str,
        build_id: &str,
        policy: Policy,
        budget: Budget,
    ) -> Result<Arc<Self>> {
        if policy.scope.is_nil()
            || policy.expires <= Instant::now()
            || policy.max_age.is_zero()
            || policy
                .negative_age
                .is_some_and(|age| age.is_zero() || age > policy.max_age)
            || api.page_tables.is_some()
            || api.plan.build_id != build_id
            || api.target.observed()? != target_digest
            || api.plan.requires_protection()
            || api.plan.has_access_exceptions()
        {
            return Err(Error::Protection);
        }
        let op = api
            .plan
            .operations
            .iter()
            .find(|op| op.id == grant.operation_id)
            .ok_or(Error::Plan)?;
        let Action::BoundedQuery(q) = &op.action else {
            return Err(Error::Plan);
        };
        if !op.service_calls.is_empty() {
            return Err(Error::Plan);
        }
        bounded::cache_table(&api.plan, q)?;
        let partition = Partition::new(budget, policy)?;
        Ok(Arc::new(Self {
            api,
            grant,
            policy,
            partition,
        }))
    }

    /// 同一分区的下限只前进。切换到新分区前由宿主独立重建可信下限。
    pub fn invalidate(&self, generation: u64) -> Result<()> {
        self.partition.advance(generation)
    }

    fn check(&self, snapshot: Snapshot, current: &impl Fn() -> Option<Snapshot>) -> Result<()> {
        if snapshot.policy != self.policy
            || current() != Some(snapshot)
            || Instant::now() >= self.policy.expires
        {
            return Err(Error::Forbidden);
        }
        self.partition.advance(snapshot.generation)
    }

    /// 每个消费者单独占在线额度。取消一次等待不会取消已被其他请求共享的读取。
    /// current 是同步、非阻塞的宿主快照读取，不能从请求正文构造。
    pub async fn read(
        self: &Arc<Self>,
        body: &[u8],
        minimum: u64,
        current: impl Fn() -> Option<Snapshot> + Send + Sync + 'static,
    ) -> Result<Read> {
        let start = tokio::time::Instant::now();
        let mut trace = Trace::start(&self.api.plan.build_id, &self.grant.operation_id);
        if body.len() > (self.api.plan.max_request_bytes as usize).min(MAX_REQUEST_BYTES) {
            return Ok(Read {
                trace,
                result: Err(Error::Limit),
            });
        }
        let permit = match trace.online(&capacity::process().online, body.len()) {
            Ok(permit) => permit,
            Err(e) => {
                return Ok(Read {
                    trace,
                    result: Err(e),
                });
            }
        };
        let snapshot = match current() {
            Some(s)
                if s.generation >= minimum
                    && s.policy == self.policy
                    && s.policy.expires > Instant::now() =>
            {
                s
            }
            _ => {
                return Ok(Read {
                    trace,
                    result: Err(Error::Protection),
                });
            }
        };
        let deadline = start + Duration::from_secs(8);
        let cache = self.clone();
        let input = body.to_owned();
        let current = Arc::new(current);
        let verify = current.clone();
        // 保留额度直到实际工作结束。任务排队也计入绝对截止时间。
        let (mut trace, result, _permit) = tokio::spawn(async move {
            if tokio::time::Instant::now() >= deadline {
                return (trace, Err(Error::Busy), permit);
            }
            let work = cache.execute(&input, snapshot, &*verify, &mut trace);
            let result = tokio::time::timeout_at(deadline, work)
                .await
                .unwrap_or(Err(Error::Busy));
            (trace, result, permit)
        })
        .await
        .map_err(|_| Error::Database)?;
        let result = result.and_then(|(bytes, expires, count)| {
            self.check(snapshot, &*current)?;
            self.api.check_cache_delivery(&mut trace)?;
            if Instant::now() >= expires || tokio::time::Instant::now() >= deadline {
                return Err(Error::Busy);
            }
            trace.result_count = Some(count);
            trace.outcome = Outcome::Read;
            Ok(bytes)
        });
        Ok(Read { trace, result })
    }

    async fn execute(
        &self,
        body: &[u8],
        snapshot: Snapshot,
        current: &(impl Fn() -> Option<Snapshot> + Sync),
        trace: &mut Trace,
    ) -> Result<(Vec<u8>, Instant, usize)> {
        self.check(snapshot, current)?;
        let op = self
            .api
            .plan
            .operations
            .iter()
            .find(|op| op.id == self.grant.operation_id)
            .ok_or(Error::Plan)?;
        let Action::BoundedQuery(q) = &op.action else {
            return Err(Error::Plan);
        };
        let admission = self.api.authorize(op, trace).await?;
        let raw = std::str::from_utf8(body).map_err(|_| Error::Input)?;
        let requested = bounded::cache_keys(&self.api.plan, q, &self.grant, raw, trace)?;
        let allowed = self.grant.keys(model(&self.api.plan, &q.model)?)?;
        // 不在授权范围内的键连缓存都不查，尤其不能据此登记“缺失”。
        let ids: Vec<Uuid> = requested
            .keys()
            .filter(|id| allowed.contains(id))
            .copied()
            .collect();
        self.check(snapshot, current)?;
        let mut counts = Counts {
            distinct: requested.len(),
            eligible: ids.len(),
            ..Counts::default()
        };
        let values = self
            .partition
            .read(
                snapshot.generation,
                &ids,
                &mut counts,
                async |owned| {
                    self.api
                        .load_keys(q, &self.grant, &owned, &admission, trace)
                        .await
                },
                || {
                    self.check(snapshot, current)?;
                    // 回源和填充共用原准入，宿主核权期间也可能失效。
                    if admission.failure().is_some() {
                        return Err(Error::Protection);
                    }
                    Ok(())
                },
            )
            .await;
        if counts.loaded == 0 {
            counts.loaded_rows = Some(0);
        }
        trace.cache = Some(counts);
        admission.check(trace)?;
        let (values, expires) = values?;
        let count = values.len();
        let mut response = serde_json::json!({});
        response[&q.result] = serde_json::Value::Array(values);
        let bytes = output::encode(&response)?;
        self.check(snapshot, current)?;
        admission.check(trace)?;
        Ok((bytes, expires, count))
    }
}

/// 处理成功或拒绝时均保留同次追踪。响应是否真正交付由宿主另核。
pub struct Read {
    pub trace: Trace,
    pub result: Result<Vec<u8>>,
}
