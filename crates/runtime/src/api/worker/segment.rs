use super::*;
use std::num::NonZeroU16;

/// 有原因才拒绝。原因代码由受信合同限定，不接受自由文本。
#[derive(Clone, Copy)]
pub struct Decision {
    pub item: Uuid,
    pub rejection: Option<NonZeroU16>,
}

pub struct Record {
    pub position: i32,
    pub decision: Decision,
    pub audit: Uuid,
}

pub struct Progress {
    pub through: i32,
    pub total: i32,
    pub rejected: i32,
    pub cancelled: bool,
    pub generation: i64,
    pub expires: Option<SystemTime>,
    pub due: SystemTime,
    pub records: Vec<Record>,
}

pub(super) fn validate(ticket: &Ticket, results: &[Decision]) -> Result<()> {
    if results.len() != ticket.items.len() {
        return Err(Error::Input);
    }
    for (r, id) in results.iter().zip(&ticket.items) {
        if *id != r.item {
            return Err(Error::Input);
        }
        if !ticket.allow_reject && r.rejection.is_some() {
            return Err(Error::Forbidden);
        }
    }
    Ok(())
}

impl<A: Authority> Worker<A> {
    /// 一次只提交当前完整段。None 只在终段提交确认后返回。
    pub async fn commit_segment(&self, t: &Ticket, results: &[Decision]) -> Result<Option<Ticket>> {
        t.validate(self.scope)?;
        validate(t, results)?;
        let request = Request::Commit(t, results);
        let key = t.identity;
        let lane = key.lane;
        self.write_fenced(
            t.size() + 8 * results.len(),
            request,
            async |tx| {
                let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
                    &key.id,
                    &lane.source_revision,
                    &lane.mapping_revision,
                    &lane.shard,
                    &t.holder,
                    &t.generation,
                    &t.through,
                    &t.expires,
                    &t.allow_reject,
                    &(results.len() as i32),
                ];
                let locked = tx
                    .query_opt(
                        "SELECT items[through+1:through+segment] FROM __nowui_task
                WHERE id=$1 AND source_revision=$2 AND mapping_revision=$3 AND shard=$4
                AND holder=$5 AND generation=$6 AND through=$7 AND until_at=$8
                AND allow_reject=$9 AND NOT cancelled FOR UPDATE",
                        &params[..9],
                    )
                    .await?
                    .ok_or(Error::Conflict)?;
                if locked.try_get::<_, Vec<Uuid>>(0)? != t.items {
                    return Err(Error::Conflict);
                }
                self.authorize(request)?;
                lease::check_time(tx, t.expires).await?;
                let reasons: Vec<_> = results
                    .iter()
                    .map(|r| r.rejection.map(|v| i32::from(v.get())))
                    .collect();
                let audit = Uuid::new_v4();
                if tx
                    .execute(
                        include_str!("commit.sql"),
                        &[
                            &key.id,
                            &t.items,
                            &reasons,
                            &audit,
                            &t.holder,
                            &t.generation,
                        ],
                    )
                    .await?
                    != 1
                {
                    return Err(Error::Conflict);
                }
                self.authorize(request)?;
                let next = tx
                    .query_opt(include_str!("advance.sql"), params)
                    .await?
                    .ok_or(Error::Conflict)?;
                let items: Vec<Uuid> = next.try_get(1)?;
                let through: i32 = next.try_get(0)?;
                if through != t.through + results.len() as i32 {
                    return Err(Error::Database);
                }
                Ok((!items.is_empty()).then(|| Ticket {
                    items,
                    through,
                    ..t.clone()
                }))
            },
            |_| Some(t.expires),
        )
        .await
    }

    /// 独立核权，按已裁决的位置分页读取，不重新领取或推进任务。
    pub async fn inspect(&self, key: Identity, after: i32) -> Result<Option<Progress>> {
        key.lane.validate()?;
        if key.id.is_nil() || !(0..=4096).contains(&after) {
            return Err(Error::Input);
        }
        let l = key.lane;
        let request = Request::Inspect(key);
        let _permit = capacity::admit(&capacity::process().background, MAX_ITEMS * 128)?;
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
            let rows = tx
                .query(
                    include_str!("inspect.sql"),
                    &[
                        &key.id,
                        &l.source_revision,
                        &l.mapping_revision,
                        &l.shard,
                        &after,
                    ],
                )
                .await?;
            tx.commit().await?;
            conn.release();
            let result = rows
                .first()
                .map(|first| -> Result<Progress> {
                    if !first.try_get::<_, bool>("valid")? {
                        return Err(Error::Protection);
                    }
                    let mut records = vec![];
                    for row in &rows {
                        if let Some(position) = row.try_get::<_, Option<i32>>("position")? {
                            let rejection = row
                                .try_get::<_, Option<i32>>("reason")?
                                .map(|v| {
                                    u16::try_from(v)
                                        .ok()
                                        .and_then(NonZeroU16::new)
                                        .ok_or(Error::Protection)
                                })
                                .transpose()?;
                            records.push(Record {
                                position,
                                decision: Decision {
                                    item: row.try_get("item")?,
                                    rejection,
                                },
                                audit: row.try_get("audit")?,
                            });
                        }
                    }
                    Ok(Progress {
                        through: first.try_get("through")?,
                        total: first.try_get("total")?,
                        cancelled: first.try_get("cancelled")?,
                        generation: first.try_get("generation")?,
                        expires: first.try_get("until_at")?,
                        due: first.try_get("due")?,
                        rejected: first.try_get("rejected")?,
                        records,
                    })
                })
                .transpose()?;
            self.authorize(request)?;
            Ok(result)
        })
        .await
    }
}
