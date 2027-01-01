//! 独立受信宿主的分段记录任务。没有业务命令、外部履约或任意 SQL 入口。
//! 一次安装绑定一个不可复用的范围。持久身份和修订均由宿主核准。
mod install;
mod lease;
mod message;
pub use message::{Delivery, Fact, MESSAGE_BYTES, MessageState, Resolution, Route};
mod segment;
mod start;
pub use install::Layout;
pub use lease::{Claim, Ticket};
pub use segment::{Decision, Progress, Record};
pub use start::Attempt;

use super::{
    Database, Error, MAX_REQUEST_BYTES, Result,
    capacity::{self, Deadline},
    db::{Lease, Target},
    input::MAX_ITEMS,
};
use deadpool_postgres::Pool;
use std::{
    collections::BTreeSet,
    sync::{Arc, OnceLock},
    time::SystemTime,
};
use tokio_postgres::Transaction;
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Lane {
    pub source_revision: Uuid,
    pub mapping_revision: Uuid,
    pub shard: i32,
}
impl Lane {
    fn validate(self) -> Result<()> {
        if self.source_revision.is_nil() || self.mapping_revision.is_nil() || self.shard < 0 {
            return Err(Error::Input);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Identity {
    pub id: Uuid,
    pub lane: Lane,
}

/// 仅限明确允许分段的本地记录合同。items 是原顺序的不可变原项身份。
pub struct Task {
    pub identity: Identity,
    /// UTC 微秒，宿主交接前须明确精度。
    pub due: SystemTime,
    pub items: Vec<Uuid>,
    pub segment: u16,
    pub allow_reject: bool,
}

#[derive(Clone, Copy)]
pub enum Request<'a> {
    Register(&'a [Task]),
    Claim(Claim),
    /// 仅核准当前整批票据的执行交接，不授予效果写回资格。
    Start(&'a [Ticket]),
    InspectAttempt(Identity, i64),
    Renew(&'a [Ticket], u32),
    Cancel(Identity),
    Commit(&'a Ticket, &'a [Decision]),
    Inspect(Identity),
    /// 与 Commit 同时核准，只为成功项派生固定路径。
    Emit(Route, &'a Ticket, &'a [Decision]),
    /// 须允许该安装路径、通道和持有者的整批领取。
    ClaimMessages(Route, Claim),
    ResolveMessage(Delivery, Resolution),
    InspectMessage(Route, Fact),
    RetryMessage(Route, Fact, i64, std::num::NonZeroU16),
    Define(&'a super::schedule::Plan),
    Dispatch(&'a super::schedule::Plan),
    ReadSchedule(&'a super::schedule::Plan),
}

/// 必须核实际范围、操作、源版本和映射，并在失效或无法核实时拒绝。
/// Register 只可批准完整原输入和明确允许分段的合同；Claim 必须有该范围整批领取资格。
/// 同步回调须非阻塞，Commit 还要核准本段的每个原项及其结论。
/// 交接任务、开始许可、消息、续租、后续段或调度进度前会再核本次资格。
/// 提交确认后拒交不表示事务已回滚，须核对原进度，不可据此补发。
pub trait Authority: Send + Sync {
    fn allows(&self, scope: Uuid, request: Request<'_>) -> bool;
}

pub struct Worker<A> {
    pool: Pool,
    target: Arc<Target>,
    scope: Uuid,
    installation: String,
    authority: A,
    layout: Layout,
    instance: Uuid,
    consumer: Option<Uuid>,
    drain_until: OnceLock<tokio::time::Instant>,
}

pub(super) fn registration_size(tasks: &[Task]) -> Result<usize> {
    if tasks.is_empty() || tasks.len() > MAX_ITEMS {
        return Err(Error::Limit);
    }
    let mut seen = BTreeSet::new();
    let mut bytes = 0;
    for task in tasks {
        task.identity.lane.validate()?;
        if !task
            .due
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_err(|_| Error::Input)?
            .subsec_nanos()
            .is_multiple_of(1000)
            || task.identity.id.is_nil()
            || !seen.insert(task.identity.id)
            || task.items.is_empty()
            || task.segment == 0
            || usize::from(task.segment) > MAX_ITEMS
        {
            return Err(Error::Input);
        }
        if task.items.len() > 4096 {
            return Err(Error::Limit);
        }
        // 包含转为十进制/UUID 文本和数组包装所需的上界。
        bytes += 256 + 40 * task.items.len();
        if bytes > MAX_REQUEST_BYTES {
            return Err(Error::Limit);
        }
        let mut items = BTreeSet::new();
        if task.items.iter().any(|id| id.is_nil() || !items.insert(id)) {
            return Err(Error::Input);
        }
    }
    Ok(bytes)
}

impl<A: Authority> Worker<A> {
    /// 停收新任务、调度、消息领取、重投及核对，不再续租。只允许在原租约和排空期限内写回已领的工作。
    /// 宿主须停止分派，等在途调用结束后释放本实例。重复停止不能延长排空时间。
    pub fn stop(&self) {
        self.drain_until
            .get_or_init(|| tokio::time::Instant::now() + capacity::WORK_LIMIT);
    }

    fn check_stop(&self, request: Request<'_>) -> Result<()> {
        if let Some(end) = self.drain_until.get()
            && (!matches!(request, Request::Commit(..) | Request::ResolveMessage(..))
                || tokio::time::Instant::now() >= *end)
        {
            return Err(Error::Busy);
        }
        Ok(())
    }

    pub(super) fn authorize(&self, request: Request<'_>) -> Result<()> {
        self.check_stop(request)?;
        if matches!(
            request,
            Request::Define(_)
                | Request::Dispatch(_)
                | Request::ReadSchedule(_)
                | Request::Start(_)
                | Request::InspectAttempt(..)
        ) && self.layout != Layout::Scheduled
        {
            return Err(Error::Plan);
        }
        if self.target.changed() {
            return Err(Error::Protection);
        }
        if !self.authority.allows(self.scope, request) {
            return Err(Error::Forbidden);
        }
        if let Request::Commit(ticket, results) = request
            && results.iter().any(|r| r.rejection.is_none())
            && self.layout.routes().iter().any(|&route| {
                !self
                    .authority
                    .allows(self.scope, Request::Emit(route, ticket, results))
            })
        {
            return Err(Error::Forbidden);
        }
        self.check_stop(request)
    }

    pub(super) async fn read<T>(
        &self,
        bytes: usize,
        request: Request<'_>,
        query: impl AsyncFnOnce(&Transaction<'_>) -> Result<Vec<tokio_postgres::Row>>,
        decode: impl FnOnce(&[tokio_postgres::Row]) -> Result<T>,
    ) -> Result<T> {
        let _permit = capacity::admit(&capacity::process().background, bytes)?;
        capacity::read(async {
            self.authorize(request)?;
            let mut conn = Lease::acquire(&self.pool).await?;
            let tx = conn
                .client()
                .build_transaction()
                .read_only(true)
                .start()
                .await?;
            self.check(&tx).await?;
            self.authorize(request)?;
            let rows = query(&tx).await?;
            tx.commit().await?;
            conn.release();
            let result = decode(&rows)?;
            self.authorize(request)?;
            Ok(result)
        })
        .await
    }

    pub(super) async fn write<T>(
        &self,
        bytes: usize,
        request: Request<'_>,
        work: impl AsyncFnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        self.write_fenced(bytes, request, work, |_| None).await
    }

    async fn write_fenced<T>(
        &self,
        bytes: usize,
        request: Request<'_>,
        work: impl AsyncFnOnce(&Transaction<'_>) -> Result<T>,
        expires: impl FnOnce(&T) -> Option<SystemTime>,
    ) -> Result<T> {
        Deadline::run_until(self.drain_until.get().copied(), async |deadline| {
            let _reservation = capacity::admit(&capacity::process().background, bytes)?;
            self.authorize(request)?;
            let mut conn = Lease::acquire(&self.pool).await?;
            let tx = conn.client().transaction().await?;
            self.check(&tx).await?;
            self.authorize(request)?;
            let outcome = async {
                let value = work(&tx).await?;
                self.authorize(request)?;
                // 持锁期间最后一次核权完成后，才向数据库取本批最早期限的有效性。
                if let Some(end) = expires(&value) {
                    lease::check_time(&tx, end).await?;
                }
                if self.target.changed() {
                    return Err(Error::Protection);
                }
                self.check_stop(request)?;
                Ok(value)
            }
            .await;
            let result = match outcome {
                Ok(value) => value,
                Err(error) => {
                    tx.rollback().await?;
                    conn.release();
                    return Err(error);
                }
            };
            deadline.dispatch()?;
            tx.commit().await.map_err(|_| Error::CommitUnknown)?;
            conn.release();
            // 等待确认时可能停收或撤权。只对会交付处理权、原项或调度位置的操作复核。
            if matches!(
                request,
                Request::Claim(_)
                    | Request::Start(_)
                    | Request::ClaimMessages(..)
                    | Request::Renew(..)
                    | Request::Commit(..)
                    | Request::Dispatch(_)
            ) {
                self.authorize(request)?;
            }
            Ok(result)
        })
        .await
    }

    pub async fn register(&self, tasks: &[Task]) -> Result<()> {
        let bytes = registration_size(tasks)?;
        self.write(bytes, Request::Register(tasks), async |tx| {
            self.register_in(tx, tasks).await
        })
        .await
    }

    /// 调度器仅可在同一 Worker 的 write 事务中复用。任务、触发与游标必须一起提交。
    pub(super) async fn register_in(&self, tx: &Transaction<'_>, tasks: &[Task]) -> Result<()> {
        registration_size(tasks)?;
        self.authorize(Request::Register(tasks))?;
        let rows = serde_json::Value::Array(
            tasks
                .iter()
                .map(|task| {
                    let lane = task.identity.lane;
                    serde_json::json!({
                        "id": task.identity.id.to_string(),
                        "source_revision": lane.source_revision.to_string(),
                        "mapping_revision": lane.mapping_revision.to_string(),
                        "shard": lane.shard,
                        "items": task.items.iter().map(Uuid::to_string).collect::<Vec<_>>(),
                        "segment": task.segment,
                        "allow_reject": task.allow_reject
                    })
                })
                .collect(),
        );
        let dates: Vec<_> = tasks.iter().map(|t| t.due).collect();
        let n = tx
            .execute(include_str!("worker/register.sql"), &[&rows, &dates])
            .await?;
        if n != tasks.len() as u64 {
            return Err(Error::Conflict);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::UNIX_EPOCH;

    fn task(id: u128, count: u128) -> Task {
        Task {
            identity: Identity {
                id: Uuid::from_u128(id),
                lane: Lane {
                    source_revision: Uuid::from_u128(1),
                    mapping_revision: Uuid::from_u128(2),
                    shard: 0,
                },
            },
            due: UNIX_EPOCH,
            items: (1..=count).map(Uuid::from_u128).collect(),
            segment: 3,
            allow_reject: false,
        }
    }

    #[test]
    fn registration_bounds_apply_to_the_whole_batch() {
        assert!(registration_size(&[task(1, 4096)]).is_ok());
        assert_eq!(
            registration_size(&[task(1, 4096), task(2, 4096)]),
            Err(Error::Limit)
        );
        assert_eq!(
            registration_size(&[task(1, 1), task(1, 2)]),
            Err(Error::Input)
        );
        let mut input = task(1, 2);
        input.items.swap(0, 1);
        assert!(registration_size(std::slice::from_ref(&input)).is_ok());
        input.items[0] = input.items[1];
        assert_eq!(registration_size(&[input]), Err(Error::Input));
    }

    #[test]
    fn start_batch_requires_distinct_tasks_one_holder_and_lane() {
        let scope = Uuid::new_v4();
        let t = Ticket {
            identity: task(7, 1).identity,
            holder: Uuid::new_v4(),
            generation: 1,
            expires: UNIX_EPOCH,
            through: 0,
            items: task(7, 1).items,
            allow_reject: false,
            scope,
        };
        let mut other = t.clone();
        assert!(lease::validate_batch(&[], scope).is_err());
        assert!(lease::validate_batch(&[t.clone(), other.clone()], scope).is_err());
        other.identity.id = Uuid::new_v4();
        let valid = |b: Ticket| lease::validate_batch(&[t.clone(), b], scope).is_ok();
        assert!(valid(other.clone()));
        assert!(!valid(Ticket {
            holder: Uuid::new_v4(),
            ..other.clone()
        }));
        assert!(!valid(Ticket {
            scope: Uuid::new_v4(),
            ..other.clone()
        }));
        other.identity.lane.shard += 1;
        assert!(!valid(other));
        assert!(matches!(
            lease::validate_batch(&vec![t; MAX_ITEMS + 1], scope),
            Err(Error::Limit)
        ));
    }

    #[test]
    fn only_explicit_installation_and_authority_can_start_before_stop() {
        struct StartOnly;
        impl Authority for StartOnly {
            fn allows(&self, _: Uuid, r: Request<'_>) -> bool {
                matches!(r, Request::Start(_))
            }
        }
        let scope = Uuid::new_v4();
        let t = Ticket {
            identity: task(7, 1).identity,
            holder: Uuid::new_v4(),
            generation: 1,
            expires: UNIX_EPOCH,
            through: 0,
            items: task(7, 1).items,
            allow_reject: false,
            scope,
        };
        let request = Request::Start(std::slice::from_ref(&t));
        for layout in [Layout::Tasks, Layout::Scheduled] {
            let db=serde_json::from_value(serde_json::json!({"port":0,"name":"offline","user":"offline","password":"","schema":"nu_offline"})).unwrap();
            let w = Worker::bind(db, scope, layout, StartOnly, "0".repeat(64)).unwrap();
            if layout != Layout::Scheduled {
                assert_eq!(w.authorize(request), Err(Error::Plan));
                continue;
            }
            assert_eq!(w.authorize(request), Ok(()));
            assert_eq!(
                w.authorize(Request::InspectAttempt(t.identity, 1)),
                Err(Error::Forbidden)
            );
            assert_eq!(w.authorize(Request::Commit(&t, &[])), Err(Error::Forbidden));
            w.stop();
            assert_eq!(w.authorize(request), Err(Error::Busy));
        }
    }

    #[test]
    fn segment_keeps_positions_and_rejects_only_when_permitted() {
        let task = task(7, 3);
        let mut t = Ticket {
            identity: task.identity,
            holder: Uuid::new_v4(),
            generation: 1,
            expires: UNIX_EPOCH,
            through: 0,
            items: task.items,
            allow_reject: false,
            scope: Uuid::new_v4(),
        };
        let mut records: Vec<_> = t
            .items
            .iter()
            .map(|&item| Decision {
                item,
                rejection: None,
            })
            .collect();
        assert!(segment::validate(&t, &records).is_ok());
        assert_eq!(segment::validate(&t, &records[..2]), Err(Error::Input));
        records.swap(0, 1);
        assert_eq!(segment::validate(&t, &records), Err(Error::Input));
        records.swap(0, 1);
        records[2].rejection = std::num::NonZeroU16::new(1);
        assert_eq!(segment::validate(&t, &records), Err(Error::Forbidden));
        t.allow_reject = true;
        assert!(segment::validate(&t, &records).is_ok());
        assert_eq!(t.validate(Uuid::new_v4()), Err(Error::Input));
    }
}
