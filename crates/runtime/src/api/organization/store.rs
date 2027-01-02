//! 仅受信宿主可调用。单一安装对应一张关系图，各应用必须共享同一份实际原件。
mod reporting;
pub use reporting::ReportingApproval;

use super::{CommitPermit, Reporting, ReportingChange};
use crate::api::{
    Database, Error, Result,
    access::MAX_KEYS,
    authorization::{Principal, Verified},
    capacity::{self, Deadline},
    db::{Lease, Target},
    input::MAX_ITEMS,
};
use deadpool_postgres::Pool;
use std::{collections::HashSet, sync::Arc, time::SystemTime};
use tokio_postgres::{IsolationLevel, Transaction};
use uuid::Uuid;

#[derive(Clone, PartialEq, Eq)]
pub struct Installation {
    pub graph: Uuid,
    pub epoch: Uuid,
    pub digest: String,
}

/// 四项都须来自本次独立批准。重聘即使人员、单元和岗位相同也须分配新 id。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Appointment {
    pub id: Uuid,
    pub person: Uuid,
    pub unit: Uuid,
    pub post: Uuid,
}

pub struct State {
    pub started_at: SystemTime,
    pub ended_at: Option<SystemTime>,
    pub reporting: Reporting,
}

#[derive(Clone, PartialEq, Eq)]
pub enum Action {
    Appoint,
    Inspect,
    /// 与 Approval.items 同序，每份任职须由该项路径同时批准原集合和目标集合。
    ChangeReporting(Vec<ReportingApproval>),
}

#[derive(Clone, Copy)]
enum Request<'a> {
    Appoint(&'a [Appointment]),
    Inspect(&'a [Appointment]),
    ChangeReporting(&'a [ReportingChange]),
}

impl Request<'_> {
    fn bytes(self) -> Result<usize> {
        match self {
            Self::Appoint(items) | Self::Inspect(items) => {
                check_items(items)?;
                Ok(size_of_val(items))
            }
            Self::ChangeReporting(changes) => reporting::bytes(changes),
        }
    }
}

/// 两种结果均已收到数据库提交确认，不可重发。拒交时不返回审计关联。
#[derive(PartialEq, Eq)]
pub enum AppointmentOutcome {
    Delivered(Uuid),
    CommittedUndelivered,
}

impl AppointmentOutcome {
    fn confirmed(trace: Uuid, delivery: Result<()>) -> Self {
        match delivery {
            Ok(()) => Self::Delivered(trace),
            Err(_) => Self::CommittedUndelivered,
        }
    }
}

pub struct Approval {
    pub installation: Installation,
    pub action: Action,
    /// 有效期取本次会话、所选任职和全部实际授权路径的交集。
    pub current: Verified,
    /// 与原项逐一对应。每项必须由同一条完整授权路径覆盖。
    pub items: Vec<(Appointment, Uuid)>,
}

/// 独立核实原安装、当前身份、实际根与用途、原顺序各项的全部归属和授权修订。
/// 建立还须核准新身份的分配。核对须另有原身份、归属与汇报关系的读取资格。
/// 同步回调不得阻塞，缺少依据时拒绝。跨进程须共享同一授权和提交保护来源。
pub trait Authority: Send + Sync {
    type Proof;
    type Permit<'a>: CommitPermit
    where
        Self: 'a;
    /// 从原证明定位当前批准，不能根据待执行请求补造批准。
    fn current(&self, proof: &Self::Proof) -> Option<Approval>;
    /// 为本次写入取得与撤权互斥的保护。持有期间仍须能同步核权。
    fn try_commit(&self, proof: &Self::Proof, approval: &Approval) -> Option<Self::Permit<'_>>;
}

pub struct Store<A> {
    pool: Pool,
    pub(super) target: Arc<Target>,
    pub(super) installation: Installation,
    authority: A,
}

fn digest(bytes: &[u8]) -> bool {
    bytes.len() == 64 && bytes.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn check_items(items: &[Appointment]) -> Result<()> {
    if items.is_empty() {
        return Err(Error::Input);
    }
    if items.len() > MAX_ITEMS {
        return Err(Error::Limit);
    }
    let mut ids = HashSet::new();
    for item in items {
        if [item.id, item.person, item.unit, item.post]
            .iter()
            .any(Uuid::is_nil)
            || !ids.insert(item.id)
        {
            return Err(Error::Input);
        }
    }
    Ok(())
}

impl Approval {
    fn check(
        &self,
        installation: &Installation,
        request: Request<'_>,
        original: Option<&Self>,
    ) -> Result<()> {
        let context = self.current.context;
        let root = context.root;
        let scope = root.scope;
        let now = SystemTime::now();
        if !context.valid(None)
            || [
                scope.environment,
                scope.application,
                scope.domain,
                root.operation,
            ]
            .iter()
            .any(Uuid::is_nil)
            || !digest(&root.build_id)
            || self.current.expires_at <= now
            || &self.installation != installation
            || self.items.len() > MAX_ITEMS
            || self.items.iter().any(|(_, path)| path.is_nil())
            || original.is_some_and(|old| {
                old.current.expires_at <= now
                    || old.current.context != context
                    || old.items != self.items
                    || old.action != self.action
            })
        {
            return Err(Error::Forbidden);
        }
        match (&self.action, request) {
            (Action::Appoint, Request::Appoint(items))
            | (Action::Inspect, Request::Inspect(items))
                if self.items.iter().map(|(item, _)| item).eq(items) =>
            {
                Ok(())
            }
            (Action::ChangeReporting(approved), Request::ChangeReporting(items)) => {
                reporting::check_approval(&self.items, approved, items)
            }
            _ => Err(Error::Forbidden),
        }
    }
}

impl<A: Authority> Store<A> {
    /// 原件由宿主独立保管，首次及后续每笔事务都核本次实际目标。
    pub fn bind(database: Database, installation: Installation, authority: A) -> Result<Self> {
        if installation.graph.is_nil()
            || installation.epoch.is_nil()
            || !digest(installation.digest.as_bytes())
        {
            return Err(Error::Plan);
        }
        let (pool, target) = database.pool()?;
        Ok(Self {
            pool,
            target,
            installation,
            authority,
        })
    }

    fn authorize(
        &self,
        proof: &A::Proof,
        request: Request<'_>,
        previous: Option<&Approval>,
    ) -> Result<Approval> {
        let mut next = self.authority.current(proof).ok_or(Error::Forbidden)?;
        if let Action::ChangeReporting(rows) = &mut next.action {
            reporting::prepare(rows)?;
        }
        next.check(&self.installation, request, previous)?;
        if self.target.changed() {
            return Err(Error::Protection);
        }
        Ok(next)
    }

    /// 建立时只返回整批审计关联。确认不明须停用原提交范围，禁止补发。
    pub async fn appoint(
        &self,
        proof: &A::Proof,
        items: &[Appointment],
    ) -> Result<AppointmentOutcome> {
        let trace = Uuid::new_v4();
        let (_, original) = self
            .run(proof, Request::Appoint(items), async |tx, approval| {
                let context = approval.current.context;
                let Principal::Login {
                    subject,
                    appointment,
                    ..
                } = context.principal
                else {
                    return Err(Error::Forbidden);
                };
                let root = context.root;
                let scope = root.scope;
                let build = std::str::from_utf8(&root.build_id).map_err(|_| Error::Protection)?;
                let ids: Vec<_> = items.iter().map(|v| v.id).collect();
                let people: Vec<_> = items.iter().map(|v| v.person).collect();
                let units: Vec<_> = items.iter().map(|v| v.unit).collect();
                let posts: Vec<_> = items.iter().map(|v| v.post).collect();
                let paths: Vec<_> = approval.items.iter().map(|(_, path)| *path).collect();
                let sql = "SELECT __nowui_appoint($1,$2,$3,$4,$5,$6,$7,$8,
                    $9,$10,$11,$12,$13,$14,$15,$16)";
                let row = tx
                    .query_one(
                        sql,
                        &[
                            &self.installation.graph,
                            &self.installation.epoch,
                            &ids,
                            &people,
                            &units,
                            &posts,
                            &paths,
                            &trace,
                            &subject,
                            &appointment,
                            &context.revision,
                            &scope.environment,
                            &scope.application,
                            &scope.domain,
                            &root.operation,
                            &build,
                        ],
                    )
                    .await?;
                match row.try_get::<_, i64>(0)? {
                    0 => Err(Error::Forbidden),
                    n if n == items.len() as i64 => Ok(()),
                    _ => Err(Error::Protection),
                }
            })
            .await?;
        // 只在收到 COMMIT 确认后才到这里，末次拒交不能抹去已知事实。
        let delivery = self.authorize(proof, Request::Appoint(items), Some(&original));
        Ok(AppointmentOutcome::confirmed(trace, delivery.map(|_| ())))
    }

    /// 按原顺序核对现状。只有查无返回 None，归属不符整批拒交。查无不证明原提交已回滚。
    pub async fn inspect(
        &self,
        proof: &A::Proof,
        items: &[Appointment],
    ) -> Result<Vec<Option<State>>> {
        let (result, original) = self
            .run(proof, Request::Inspect(items), async |tx, approval| {
                let Principal::Login { appointment, .. } = approval.current.context.principal
                else {
                    return Err(Error::Forbidden);
                };
                let ids: Vec<_> = items.iter().map(|v| v.id).collect();
                let limit = (MAX_KEYS + 1) as i64;
                let rows = tx
                    .query(include_str!("inspect.sql"), &[&ids, &appointment, &limit])
                    .await?;
                if rows.is_empty() {
                    return Err(Error::Forbidden);
                }
                if rows.len() != items.len() {
                    return Err(Error::Protection);
                }
                let mut result = Vec::with_capacity(items.len());
                let mut edges = 0;
                for (row, requested) in rows.iter().zip(items) {
                    let Some(id) = row.try_get::<_, Option<Uuid>>(0)? else {
                        result.push(None);
                        continue;
                    };
                    let actual = Appointment {
                        id,
                        person: row.try_get(1)?,
                        unit: row.try_get(2)?,
                        post: row.try_get(3)?,
                    };
                    if actual != *requested {
                        return Err(Error::Forbidden);
                    }
                    let managers: Vec<Uuid> = row.try_get(7)?;
                    edges += managers.len();
                    if edges > MAX_KEYS {
                        return Err(Error::Limit);
                    }
                    result.push(Some(State {
                        started_at: row.try_get(4)?,
                        ended_at: row.try_get(5)?,
                        reporting: Reporting {
                            appointment: id,
                            version: row.try_get(6)?,
                            managers,
                        },
                    }));
                }
                Ok(result)
            })
            .await?;
        self.authorize(proof, Request::Inspect(items), Some(&original))?;
        Ok(result)
    }

    async fn run<T>(
        &self,
        proof: &A::Proof,
        request: Request<'_>,
        work: impl AsyncFnOnce(&Transaction<'_>, &Approval) -> Result<T>,
    ) -> Result<(T, Approval)> {
        Deadline::run(async |deadline| {
            let bytes = request.bytes()?;
            let read = matches!(request, Request::Inspect(_));
            let capacity = capacity::process();
            let _permit = capacity::admit(
                if read {
                    &capacity.recovery
                } else {
                    &capacity.online
                },
                bytes,
            )?;
            let authorize = |previous| self.authorize(proof, request, previous);
            let original = authorize(None)?;
            let mut conn = Lease::acquire(&self.pool).await?;
            let tx = conn
                .client()
                .build_transaction()
                .isolation_level(IsolationLevel::ReadCommitted)
                .read_only(read)
                .start()
                .await?;
            self.verify(&tx).await?;
            authorize(Some(&original))?;
            let result = work(&tx, &original).await;
            // 唯一键竞争、任职锁及核对都可能等待。失权时不交出冲突或原件。
            authorize(Some(&original))?;
            let output = result?;
            if read {
                tx.commit().await?;
            } else {
                let permit = self
                    .authority
                    .try_commit(proof, &original)
                    .ok_or(Error::Forbidden)?;
                authorize(Some(&original))?;
                deadline.commit_with(tx, permit).await?;
            }
            conn.release();
            Ok((output, original))
        })
        .await
    }
}

#[cfg(test)]
mod tests;
