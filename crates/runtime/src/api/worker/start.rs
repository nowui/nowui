//! 可选调度安装的领取与开始交接。开始仅说明宿主获准进入本代处理，
//! 不证明业务效果已经执行。开始确认不明时只核对，不能按未开始重发。
use super::*;

pub struct Attempt {
    pub through: i32,
    pub claimed_at: SystemTime,
    pub initial_until: SystemTime,
    pub started_at: Option<SystemTime>,
}

impl<A: Authority> Worker<A> {
    pub(in crate::api) fn tracks_starts(&self) -> bool {
        self.layout == Layout::ScheduledStarts
    }

    /// 同持有者和同通道的一批当前票据。每代至多开始一次，后续段沿用这一交接。
    pub async fn start(&self, batch: &[Ticket]) -> Result<()> {
        let first = lease::validate_batch(batch, self.scope)?;
        let lane = first.identity.lane;
        let request = Request::Start(batch);
        self.write_fenced(
            batch.iter().map(Ticket::size).sum(),
            request,
            async |tx| {
                let mut ordered: Vec<_> = batch.iter().collect();
                ordered.sort_unstable_by_key(|t| t.identity.id);
                let ids: Vec<_> = ordered.iter().map(|t| t.identity.id).collect();
                let sizes: Vec<_> = ordered.iter().map(|t| t.items.len() as i32).collect();
                let rows = tx
                    .query(
                        include_str!("lock_start.sql"),
                        &[
                            &ids,
                            &first.holder,
                            &lane.source_revision,
                            &lane.mapping_revision,
                            &lane.shard,
                            &sizes,
                        ],
                    )
                    .await?;
                if rows.len() != batch.len() {
                    return Err(Error::Conflict);
                }
                for (r, t) in rows.iter().zip(ordered) {
                    if r.try_get::<_, Uuid>(0)? != t.identity.id
                        || r.try_get::<_, i64>(1)? != t.generation
                        || r.try_get::<_, i32>(2)? != t.through
                        || r.try_get::<_, SystemTime>(3)? != t.expires
                        || r.try_get::<_, bool>(4)? != t.allow_reject
                        || r.try_get::<_, Vec<Uuid>>(5)? != t.items
                    {
                        return Err(Error::Conflict);
                    }
                }
                self.authorize(request)?;
                let n = tx
                    .execute(
                        "INSERT INTO __nowui_start(task,generation)
                    SELECT id,generation FROM __nowui_task WHERE id=ANY($1)
                    AND until_at>clock_timestamp() ORDER BY id
                    ON CONFLICT (task,generation) DO NOTHING",
                        &[&ids],
                    )
                    .await?;
                if n != batch.len() as u64 {
                    return Err(Error::Conflict);
                }
                Ok(())
            },
            |_| batch.iter().map(|t| t.expires).min(),
        )
        .await
    }

    /// 按原任务及代次只读核对，不交付持有者，也不授予继续执行权。
    pub async fn inspect_attempt(&self, key: Identity, generation: i64) -> Result<Option<Attempt>> {
        key.lane.validate()?;
        if key.id.is_nil() || generation < 1 {
            return Err(Error::Input);
        }
        let l = key.lane;
        self.read(
            128,
            Request::InspectAttempt(key, generation),
            async |tx| {
                Ok(tx
                    .query(
                        "SELECT c.through,c.claimed_at,c.initial_until,s.started_at
                FROM __nowui_task t JOIN __nowui_claim c ON c.task=t.id
                LEFT JOIN __nowui_start s ON s.task=c.task AND s.generation=c.generation
                WHERE t.id=$1 AND t.source_revision=$2 AND t.mapping_revision=$3 AND t.shard=$4
                AND c.generation=$5 AND c.generation<=t.generation",
                        &[
                            &key.id,
                            &l.source_revision,
                            &l.mapping_revision,
                            &l.shard,
                            &generation,
                        ],
                    )
                    .await?)
            },
            |rows| {
                rows.first()
                    .map(|r| {
                        Ok(Attempt {
                            through: r.try_get(0)?,
                            claimed_at: r.try_get(1)?,
                            initial_until: r.try_get(2)?,
                            started_at: r.try_get(3)?,
                        })
                    })
                    .transpose()
            },
        )
        .await
    }
}
