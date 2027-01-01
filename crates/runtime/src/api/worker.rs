//! 独立受信宿主的分段记录任务。没有业务命令、外部履约或任意 SQL 入口。
//! 一次安装绑定一个不可复用的范围。持久身份和修订均由宿主核准。
mod install;
mod lease;
pub use lease::{Claim, Ticket};

use super::{
    Database, Error, MAX_REQUEST_BYTES, Result,
    capacity::{self, Deadline},
    db::{Lease, Target},
    input::MAX_ITEMS,
};
use deadpool_postgres::Pool;
use std::{collections::BTreeSet, sync::Arc, time::SystemTime};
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
    pub due: SystemTime,
    pub items: Vec<Uuid>,
    pub segment: u16,
    pub allow_reject: bool,
}

#[derive(Clone, Copy)]
pub enum Request<'a> {
    Register(&'a [Task]),
    Claim(Claim),
    Renew(&'a [Ticket], u32),
    Cancel(Identity),
}

/// 必须核实际范围、操作、源版本和映射，并在失效或无法核实时拒绝。
pub trait Authority: Send + Sync {
    fn allows(&self, scope: Uuid, request: Request<'_>) -> bool;
}

pub struct Worker<A> {
    pool: Pool,
    target: Arc<Target>,
    scope: Uuid,
    installation: String,
    authority: A,
}

pub(super) fn registration_size(tasks: &[Task]) -> Result<usize> {
    if tasks.is_empty() || tasks.len() > MAX_ITEMS {
        return Err(Error::Limit);
    }
    let mut seen = BTreeSet::new();
    let mut bytes = 0;
    for task in tasks {
        task.identity.lane.validate()?;
        if task.identity.id.is_nil()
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
    fn authorize(&self, request: Request<'_>) -> Result<()> {
        if self.target.changed() {
            return Err(Error::Protection);
        }
        if !self.authority.allows(self.scope, request) {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    pub(super) async fn write<T>(
        &self,
        bytes: usize,
        request: Request<'_>,
        work: impl AsyncFnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        Deadline::run(async |deadline| {
            let _reservation = capacity::admit(&capacity::process().background, bytes)?;
            self.authorize(request)?;
            let mut conn = Lease::acquire(&self.pool).await?;
            let tx = conn.client().transaction().await?;
            self.check(&tx).await?;
            self.authorize(request)?;
            let result = work(&tx).await?;
            self.authorize(request)?;
            deadline.dispatch()?;
            tx.commit().await.map_err(|_| Error::CommitUnknown)?;
            conn.release();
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
        self.authorize(Request::Register(tasks))?;
        let rows = serde_json::Value::Array(
            tasks.iter().map(|t| {
            let lane=t.identity.lane;
            serde_json::json!({"id":t.identity.id.to_string(),"source_revision":lane.source_revision.to_string(),
                "mapping_revision":lane.mapping_revision.to_string(),"shard":lane.shard,
                "items":t.items.iter().map(Uuid::to_string).collect::<Vec<_>>(),"segment":t.segment,"allow_reject":t.allow_reject})
        }).collect(),
        );
        let dates: Vec<_> = tasks.iter().map(|t| t.due).collect();
        let n = tx.execute(
            "INSERT INTO __nowui_task(id,source_revision,mapping_revision,shard,due,items,segment,allow_reject)
        SELECT r.id,r.source_revision,r.mapping_revision,r.shard,($2::timestamptz[])[s.pos::int],r.items,r.segment,r.allow_reject
        FROM jsonb_array_elements($1) WITH ORDINALITY s(obj,pos)
        CROSS JOIN LATERAL jsonb_to_record(s.obj) r(id uuid,source_revision uuid,mapping_revision uuid,shard int,items uuid[],segment int,allow_reject boolean)
        ORDER BY r.id",
            &[&rows, &dates],
        ).await?;
        if n != tasks.len() as u64 {
            return Err(Error::Conflict);
        }
        Ok(())
    }
}
