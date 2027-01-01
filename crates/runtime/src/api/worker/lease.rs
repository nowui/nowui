use super::*;

#[derive(Clone, Copy)]
pub struct Claim {
    pub lane: Lane,
    pub holder: Uuid,
    /// 宿主当前能接收的任务数及编码字节。每段固定部分上界 160，每个 UUID 含长度 20。
    pub slots: u16,
    pub bytes: u32,
    pub lease_ms: u32,
}

fn duration(ms: u32) -> Result<i32> {
    if !(1..=300_000).contains(&ms) {
        return Err(Error::Input);
    }
    Ok(ms as i32)
}

impl Claim {
    pub(super) fn validate(self) -> Result<()> {
        self.lane.validate()?;
        duration(self.lease_ms)?;
        if self.holder.is_nil() {
            return Err(Error::Input);
        }
        if self.slots == 0
            || usize::from(self.slots) > MAX_ITEMS
            || self.bytes < 180
            || self.bytes as usize > MAX_REQUEST_BYTES
        {
            return Err(Error::Limit);
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Ticket {
    pub identity: Identity,
    pub holder: Uuid,
    pub generation: i64,
    pub expires: SystemTime,
    pub through: i32,
    pub items: Vec<Uuid>,
    pub allow_reject: bool,
    pub(super) scope: Uuid,
}

impl Ticket {
    pub(super) fn size(&self) -> usize {
        160 + 20 * self.items.len()
    }
    pub(super) fn validate(&self, scope: Uuid) -> Result<()> {
        self.identity.lane.validate()?;
        if self.scope != scope
            || self.identity.id.is_nil()
            || self.holder.is_nil()
            || self.generation < 1
            || !(0..4096).contains(&self.through)
            || self.items.is_empty()
            || self.items.len() > MAX_ITEMS
        {
            return Err(Error::Input);
        }
        Ok(())
    }
}

pub(super) fn validate_batch(batch: &[Ticket], scope: Uuid) -> Result<&Ticket> {
    let first = batch.first().ok_or(Error::Input)?;
    let lane = first.identity.lane;
    if batch.len() > MAX_ITEMS {
        return Err(Error::Limit);
    }
    let mut ids = BTreeSet::new();
    for t in batch {
        t.validate(scope)?;
        if t.holder != first.holder || t.identity.lane != lane || !ids.insert(t.identity.id) {
            return Err(Error::Input);
        }
    }
    Ok(first)
}

impl<A: Authority> Worker<A> {
    /// 空批也可能是锁被跳过，或队首段超过本轮预算。不得据此认定队列已空。
    pub async fn claim(&self, c: Claim) -> Result<Vec<Ticket>> {
        c.validate()?;
        let lane = c.lane;
        self.write_fenced(
            c.bytes as usize,
            Request::Claim(c),
            async |tx| {
                let rows = tx
                    .query(
                        if self.layout == Layout::Scheduled {
                            concat!(include_str!("claim.sql"), include_str!("claimed.sql"))
                        } else {
                            concat!(
                                include_str!("claim.sql"),
                                "SELECT * FROM taken ORDER BY due,id"
                            )
                        },
                        &[
                            &lane.source_revision,
                            &lane.mapping_revision,
                            &lane.shard,
                            &i64::from(c.slots),
                            &c.holder,
                            &duration(c.lease_ms)?,
                            &i64::from(c.bytes),
                        ],
                    )
                    .await?;
                let mut batch = Vec::with_capacity(rows.len());
                for r in rows {
                    let ticket = Ticket {
                        identity: Identity {
                            id: r.try_get("id")?,
                            lane,
                        },
                        holder: c.holder,
                        generation: r.try_get("generation")?,
                        expires: r.try_get("until_at")?,
                        through: r.try_get("through")?,
                        items: r.try_get("batch")?,
                        allow_reject: r.try_get("allow_reject")?,
                        scope: self.scope,
                    };
                    ticket.validate(self.scope)?;
                    batch.push(ticket);
                }
                if batch.len() > c.slots as usize
                    || batch.iter().map(Ticket::size).sum::<usize>() > c.bytes as usize
                {
                    return Err(Error::Database);
                }
                Ok(batch)
            },
            |tickets| tickets.iter().map(|t| t.expires).min(),
        )
        .await
    }

    /// 同一持有者、同一范围的一批续租。任一租约过期或已变更时整批回滚。
    pub async fn renew(&self, batch: &[Ticket], lease_ms: u32) -> Result<Vec<Ticket>> {
        let ms = duration(lease_ms)?;
        let first = validate_batch(batch, self.scope)?;
        let lane = first.identity.lane;
        let request = Request::Renew(batch, lease_ms);
        let bytes = batch.iter().map(Ticket::size).sum();
        self.write_fenced(
            bytes,
            request,
            async |tx| {
                let ids: Vec<_> = batch.iter().map(|t| t.identity.id).collect();
                let generations: Vec<_> = batch.iter().map(|t| t.generation).collect();
                let through: Vec<_> = batch.iter().map(|t| t.through).collect();
                let expires: Vec<_> = batch.iter().map(|t| t.expires).collect();
                let locked = tx
                    .query(
                        "SELECT id FROM __nowui_task WHERE id=ANY($1) AND holder=$2
                         AND source_revision=$3 AND mapping_revision=$4 AND shard=$5
                         ORDER BY id FOR UPDATE",
                        &[
                            &ids,
                            &first.holder,
                            &lane.source_revision,
                            &lane.mapping_revision,
                            &lane.shard,
                        ],
                    )
                    .await?;
                if locked.len() != batch.len() {
                    return Err(Error::Conflict);
                }
                self.authorize(request)?;
                let updated = tx
                    .query(
                        include_str!("renew.sql"),
                        &[
                            &ids,
                            &generations,
                            &through,
                            &expires,
                            &first.holder,
                            &lane.source_revision,
                            &lane.mapping_revision,
                            &lane.shard,
                            &ms,
                        ],
                    )
                    .await?;
                if updated.len() != batch.len() {
                    return Err(Error::Conflict);
                }
                let mut renewed = batch.to_vec();
                for row in updated {
                    let pos: i64 = row.try_get(0)?;
                    let t = renewed.get_mut((pos - 1) as usize).ok_or(Error::Database)?;
                    if t.allow_reject != row.try_get::<_, bool>(2)?
                        || t.items != row.try_get::<_, Vec<Uuid>>(3)?
                    {
                        return Err(Error::Conflict);
                    }
                    t.expires = row.try_get(1)?;
                }
                Ok(renewed)
            },
            |tickets| tickets.iter().map(|t| t.expires).min(),
        )
        .await
    }

    /// 与提交占同一任务行。只有取消提交已确认才能认为剩余工作已停止。
    pub async fn cancel(&self, key: Identity) -> Result<()> {
        key.lane.validate()?;
        if key.id.is_nil() {
            return Err(Error::Input);
        }
        let lane = key.lane;
        self.write(64, Request::Cancel(key), async |tx| {
            let n = tx
                .execute(
                    "UPDATE __nowui_task SET cancelled=true,holder=NULL,until_at=NULL
                WHERE id=$1 AND source_revision=$2 AND mapping_revision=$3 AND shard=$4
                AND NOT cancelled AND through<cardinality(items)",
                    &[
                        &key.id,
                        &lane.source_revision,
                        &lane.mapping_revision,
                        &lane.shard,
                    ],
                )
                .await?;
            if n != 1 {
                return Err(Error::Conflict);
            }
            Ok(())
        })
        .await
    }
}

// 已写入且仍持行锁。检查数据库返回的最早到期点，不用宿主时钟。
pub(super) async fn check_time(tx: &Transaction<'_>, end: SystemTime) -> Result<()> {
    if !tx
        .query_one("SELECT clock_timestamp() < $1::timestamptz", &[&end])
        .await?
        .try_get::<_, bool>(0)?
    {
        return Err(Error::Conflict);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_claim_requires_a_real_lane_holder_and_finite_term() {
        let claim = Claim {
            lane: Lane {
                source_revision: Uuid::new_v4(),
                mapping_revision: Uuid::new_v4(),
                shard: 0,
            },
            holder: Uuid::new_v4(),
            slots: 1,
            bytes: 180,
            lease_ms: 1000,
        };
        assert!(claim.validate().is_ok());
        for invalid in [
            Claim { slots: 0, ..claim },
            Claim {
                slots: 101,
                ..claim
            },
            Claim {
                bytes: 179,
                ..claim
            },
            Claim {
                bytes: MAX_REQUEST_BYTES as u32 + 1,
                ..claim
            },
        ] {
            assert_eq!(invalid.validate(), Err(Error::Limit));
        }
        for invalid in [
            Claim {
                holder: Uuid::nil(),
                ..claim
            },
            Claim {
                lease_ms: 0,
                ..claim
            },
            Claim {
                lane: Lane {
                    shard: -1,
                    ..claim.lane
                },
                ..claim
            },
        ] {
            assert_eq!(invalid.validate(), Err(Error::Input));
        }
    }
}
