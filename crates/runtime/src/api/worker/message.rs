//! 每次安装核准一条或两条直达路径。实际目标必须来自受信绑定，不能由消费端另行解析。
use super::*;
use std::num::NonZeroU16;
use tokio_postgres::{Row, types::ToSql};

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Route {
    pub consumer: Uuid,
    pub purpose: Uuid,
    pub destination: Uuid,
    pub target: Uuid,
    pub binding: Uuid,
}

impl Route {
    pub(super) fn ids(self) -> [Uuid; 5] {
        [
            self.consumer,
            self.purpose,
            self.destination,
            self.target,
            self.binding,
        ]
    }
    pub(super) fn validate(self) -> Result<()> {
        if self.ids().iter().any(Uuid::is_nil) {
            return Err(Error::Plan);
        }
        Ok(())
    }
}

pub(super) async fn emit(
    routes: &[Route],
    tx: &Transaction<'_>,
    ticket: &Ticket,
    results: &[Decision],
    audit: Uuid,
) -> Result<()> {
    if routes.is_empty() {
        return Ok(());
    }
    let wanted = routes.len() * results.iter().filter(|d| d.rejection.is_none()).count();
    if wanted == 0 {
        return Ok(());
    }
    let end = ticket.through + results.len() as i32;
    let columns: [Vec<Uuid>; 5] =
        std::array::from_fn(|i| routes.iter().map(|r| r.ids()[i]).collect());
    let count = tx.execute(
        "INSERT INTO __nowui_message(task,position,item,audit,consumer,purpose,destination,target,binding)
         SELECT task,position,item,audit,p.consumer,p.purpose,p.destination,p.target,p.binding
         FROM __nowui_task_record
         CROSS JOIN unnest($5::uuid[],$6::uuid[],$7::uuid[],$8::uuid[],$9::uuid[])
             AS p(consumer,purpose,destination,target,binding)
         WHERE task=$1 AND position>$2 AND position<=$3 AND audit=$4 AND reason IS NULL",
        &[
            &ticket.identity.id, &ticket.through, &end, &audit,
            &columns[0],&columns[1],&columns[2],&columns[3],&columns[4],
        ],
    ).await?;
    if count != wanted as u64 {
        return Err(Error::Protection);
    }
    Ok(())
}

/// 单个固定大小的版本 1 投递，含原事实、路径、租约和编码余量。
pub const MESSAGE_BYTES: u32 = 320;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Fact {
    pub task: Identity,
    pub position: i32,
    pub item: Uuid,
    pub audit: Uuid,
}
impl Fact {
    fn validate(self) -> Result<()> {
        self.task.lane.validate()?;
        if self.task.id.is_nil()
            || !(1..=4096).contains(&self.position)
            || self.item.is_nil()
            || self.audit.is_nil()
        {
            return Err(Error::Input);
        }
        Ok(())
    }
    fn params<'a>(&'a self, consumer: &'a Uuid) -> [&'a (dyn ToSql + Sync); 8] {
        let lane = &self.task.lane;
        [
            &self.task.id,
            &self.position,
            &self.item,
            &self.audit,
            &lane.source_revision,
            &lane.mapping_revision,
            &lane.shard,
            consumer,
        ]
    }
}

#[derive(Clone, Copy)]
pub struct Delivery {
    fact: Fact,
    route: Route,
    holder: Uuid,
    generation: i64,
    expires: SystemTime,
    instance: Uuid,
}

impl Delivery {
    pub fn fact(&self) -> Fact {
        self.fact
    }
    pub fn route(&self) -> Route {
        self.route
    }
    pub fn holder(&self) -> Uuid {
        self.holder
    }
    pub fn generation(&self) -> i64 {
        self.generation
    }
    pub fn expires(&self) -> SystemTime {
        self.expires
    }

    fn lease(&self) -> MessageState {
        MessageState::Leased {
            generation: self.generation,
            holder: self.holder,
            expires: self.expires,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Resolution {
    Record,
    Isolate(NonZeroU16),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum MessageState {
    Pending {
        generation: i64,
    },
    /// 仅说明最后一次持有。期限是否仍有效须由库时钟判断。
    Leased {
        generation: i64,
        holder: Uuid,
        expires: SystemTime,
    },
    Isolated {
        generation: i64,
        reason: NonZeroU16,
    },
    Recorded {
        generation: i64,
        completed_at: SystemTime,
    },
}

impl Route {
    fn check(self, row: &Row) -> Result<()> {
        let actual: [Uuid; 5] = [
            row.try_get("consumer")?,
            row.try_get("purpose")?,
            row.try_get("destination")?,
            row.try_get("target")?,
            row.try_get("binding")?,
        ];
        if self.ids() != actual || row.try_get::<_, i32>("version")? != 1 {
            return Err(Error::Protection);
        }
        Ok(())
    }

    fn state(self, row: &Row) -> Result<MessageState> {
        self.check(row)?;
        let generation: i64 = row.try_get("generation")?;
        let failure: Option<i32> = row.try_get("failure")?;
        let effect: Option<i64> = row.try_get("effect")?;
        match (
            row.try_get("holder")?,
            row.try_get("until_at")?,
            failure,
            row.try_get("completed_at")?,
            effect,
        ) {
            (None, None, None, None, None) => Ok(MessageState::Pending { generation }),
            (Some(holder), Some(expires), None, None, None) if generation > 0 => {
                Ok(MessageState::Leased {
                    generation,
                    holder,
                    expires,
                })
            }
            (None, None, Some(code), None, None) if generation > 0 => Ok(MessageState::Isolated {
                generation,
                reason: u16::try_from(code)
                    .ok()
                    .and_then(NonZeroU16::new)
                    .ok_or(Error::Protection)?,
            }),
            (None, None, None, Some(completed_at), Some(n)) if n == generation && n > 0 => {
                Ok(MessageState::Recorded {
                    generation,
                    completed_at,
                })
            }
            _ => Err(Error::Protection),
        }
    }
}

fn limit(c: Claim) -> Result<i64> {
    c.validate()?;
    let n = (c.bytes / MESSAGE_BYTES).min(c.slots.into());
    if n == 0 {
        return Err(Error::Limit);
    }
    Ok(n.into())
}

impl<A: Authority> Worker<A> {
    /// 双路径消费者须在领取前选定原消费者。选定不会替代各次授权，也不改变生产侧的双路义务。
    pub fn for_consumer(mut self, consumer: Uuid) -> Result<Self> {
        if self.consumer.is_some() {
            return Err(Error::Plan);
        }
        self.consumer = Some(consumer);
        self.route()?;
        Ok(self)
    }

    fn route(&self) -> Result<Route> {
        match (self.layout.routes(), self.consumer) {
            ([route], None) => Ok(*route),
            (routes, Some(id)) => routes
                .iter()
                .copied()
                .find(|r| r.consumer == id)
                .ok_or(Error::Plan),
            _ => Err(Error::Plan),
        }
    }

    /// 领取受原 Claim 槽数、库时钟租约与固定字节预算共同限制。不得从空批推断无积压。
    pub async fn claim_messages(&self, c: Claim) -> Result<Vec<Delivery>> {
        let route = self.route()?;
        let count = limit(c)?;
        let l = c.lane;
        let request = Request::ClaimMessages(route, c);
        self.write_fenced(
            c.bytes as usize,
            request,
            async |tx| {
                let rows = tx
                    .query(
                        include_str!("claim_messages.sql"),
                        &[
                            &l.source_revision,
                            &l.mapping_revision,
                            &l.shard,
                            &count,
                            &c.holder,
                            &(c.lease_ms as i32),
                            &route.consumer,
                        ],
                    )
                    .await?;
                if rows.len() > count as usize {
                    return Err(Error::Protection);
                }
                let mut tickets = Vec::with_capacity(rows.len());
                for r in rows {
                    route.check(&r)?;
                    let fact = Fact {
                        task: Identity {
                            id: r.try_get("task")?,
                            lane: l,
                        },
                        position: r.try_get("position")?,
                        item: r.try_get("item")?,
                        audit: r.try_get("audit")?,
                    };
                    fact.validate()?;
                    tickets.push(Delivery {
                        fact,
                        route,
                        instance: self.instance,
                        holder: c.holder,
                        generation: r.try_get("generation")?,
                        expires: r.try_get("until_at")?,
                    });
                }
                Ok(tickets)
            },
            |ts| ts.iter().map(|t| t.expires).min(),
        )
        .await
    }

    async fn lock_message(
        &self,
        tx: &Transaction<'_>,
        fact: Fact,
        request: Request<'_>,
    ) -> Result<MessageState> {
        let route = self.route()?;
        let row = tx
            .query_opt(
                concat!(include_str!("message_state.sql"), " FOR UPDATE OF m"),
                &fact.params(&route.consumer),
            )
            .await?
            .ok_or(Error::Conflict)?;
        self.authorize(request)?;
        route.state(&row)
    }

    /// 逐项提交，某一项隔离或过期不改变其他在途项。确认未知时仅按原事实核对。
    pub async fn resolve_message(&self, t: Delivery, result: Resolution) -> Result<()> {
        let route = self.route()?;
        t.fact.validate()?;
        if t.instance != self.instance || t.route != route || t.generation <= 0 || t.holder.is_nil()
        {
            return Err(Error::Input);
        }
        let request = Request::ResolveMessage(t, result);
        self.write_fenced(
            MESSAGE_BYTES as usize,
            request,
            async |tx| {
                let f = t.fact;
                let state = self.lock_message(tx, f, request).await?;
                if state != t.lease() {
                    return Err(Error::Conflict);
                }
                lease::check_time(tx, t.expires).await?;
                let reason = match result {
                    Resolution::Record => None,
                    Resolution::Isolate(reason) => Some(i32::from(reason.get())),
                };
                let row = tx
                    .query_one(
                        include_str!("resolve_message.sql"),
                        &[
                            &f.task.id,
                            &f.position,
                            &t.holder,
                            &t.generation,
                            &t.expires,
                            &reason,
                            &route.consumer,
                        ],
                    )
                    .await?;
                if !row.try_get::<_, bool>(0)? {
                    return Err(Error::Conflict);
                }
                Ok(())
            },
            |_| Some(t.expires),
        )
        .await
    }

    /// 每次只批准一个已隔离代次。不能重投在途、未知或已经生效的项。
    pub async fn retry_message(&self, f: Fact, generation: i64, reason: NonZeroU16) -> Result<()> {
        f.validate()?;
        if generation <= 0 {
            return Err(Error::Input);
        }
        let route = self.route()?;
        let request = Request::RetryMessage(route, f, generation, reason);
        self.write(MESSAGE_BYTES as usize, request, async |tx| {
            let state = self.lock_message(tx, f, request).await?;
            if state != (MessageState::Isolated { generation, reason }) {
                return Err(Error::Conflict);
            }
            let n = tx.execute(
                "UPDATE __nowui_message SET failure=NULL
                 WHERE task=$1 AND position=$2 AND generation=$3 AND failure=$4 AND consumer=$5 AND completed_at IS NULL",
                &[&f.task.id, &f.position, &generation, &i32::from(reason.get()), &route.consumer],
            ).await?;
            if n != 1 {
                return Err(Error::Conflict);
            }
            Ok(())
        }).await
    }

    /// 核对不领取、不确认。缺原记录或查不到时保留未知。
    pub async fn inspect_message(&self, f: Fact) -> Result<Option<MessageState>> {
        f.validate()?;
        let route = self.route()?;
        self.read(
            MESSAGE_BYTES as usize,
            Request::InspectMessage(route, f),
            async |tx| {
                Ok(tx
                    .query(
                        include_str!("message_state.sql"),
                        &f.params(&route.consumer),
                    )
                    .await?)
            },
            |rows| match rows {
                [] => Ok(None),
                [row] => route.state(row).map(Some),
                _ => Err(Error::Protection),
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claim() -> Claim {
        Claim {
            lane: Lane {
                source_revision: Uuid::new_v4(),
                mapping_revision: Uuid::new_v4(),
                shard: 0,
            },
            holder: Uuid::new_v4(),
            slots: 2,
            bytes: MESSAGE_BYTES,
            lease_ms: 3000,
        }
    }

    #[test]
    fn message_budget_never_rounds_up() {
        let c = claim();
        for (bytes, expected) in [
            (MESSAGE_BYTES - 1, Err(Error::Limit)),
            (MESSAGE_BYTES, Ok(1)),
            (MESSAGE_BYTES * 2 - 1, Ok(1)),
            (MESSAGE_BYTES * 3, Ok(2)),
        ] {
            assert_eq!(limit(Claim { bytes, ..c }), expected);
        }
        assert_eq!(limit(Claim { slots: 101, ..c }), Err(Error::Limit));
        assert_eq!(limit(Claim { lease_ms: 0, ..c }), Err(Error::Input));
    }

    struct CommitOnly;
    impl Authority for CommitOnly {
        fn allows(&self, _: Uuid, r: Request<'_>) -> bool {
            matches!(r, Request::Commit(..))
        }
    }

    #[test]
    fn paired_installation_separates_consumers_and_destinations() {
        let a = Route {
            consumer: Uuid::new_v4(),
            purpose: Uuid::new_v4(),
            destination: Uuid::new_v4(),
            target: Uuid::new_v4(),
            binding: Uuid::new_v4(),
        };
        let b = Route {
            consumer: Uuid::new_v4(),
            destination: Uuid::new_v4(),
            target: Uuid::new_v4(),
            ..a
        };
        for wrong in [
            Route {
                consumer: a.consumer,
                ..b
            },
            Route {
                destination: a.destination,
                ..b
            },
            Route {
                target: a.target,
                ..b
            },
        ] {
            assert_eq!(Layout::Paired([a, wrong]).validate(), Err(Error::Plan));
        }
        let layout = Layout::Paired([a, b]);
        assert!(layout.validate().is_ok());
        assert!(layout.routes() == [a, b]);
    }

    #[test]
    fn successful_items_require_emission_and_stop_does_not_extend_leases() {
        let c = claim();
        let route = Route {
            consumer: Uuid::new_v4(),
            purpose: Uuid::new_v4(),
            destination: Uuid::new_v4(),
            target: Uuid::new_v4(),
            binding: Uuid::new_v4(),
        };
        assert_eq!(
            Route {
                binding: Uuid::nil(),
                ..route
            }
            .validate(),
            Err(Error::Plan)
        );
        let scope = Uuid::new_v4();
        let db=serde_json::from_value(serde_json::json!({"port":0,"name":"offline","user":"offline","password":"","schema":"nu_offline"})).unwrap();
        let w = Worker::bind(
            db,
            scope,
            Layout::Messages(route),
            CommitOnly,
            "0".repeat(64),
        )
        .unwrap();
        let task = Identity {
            id: Uuid::new_v4(),
            lane: c.lane,
        };
        let t = Ticket {
            identity: task,
            holder: c.holder,
            scope,
            items: vec![Uuid::new_v4(), Uuid::new_v4()],
            generation: 1,
            expires: SystemTime::now(),
            through: 0,
            allow_reject: true,
        };
        let mut results = t
            .items
            .iter()
            .map(|item| Decision {
                item: *item,
                rejection: NonZeroU16::new(1),
            })
            .collect::<Vec<_>>();
        assert!(w.authorize(Request::Commit(&t, &results)).is_ok());
        results[1].rejection = None;
        assert_eq!(
            w.authorize(Request::Commit(&t, &results)),
            Err(Error::Forbidden)
        );
        let fact = Fact {
            task,
            position: 2,
            item: t.items[1],
            audit: Uuid::new_v4(),
        };
        assert_eq!(
            Fact {
                position: 0,
                ..fact
            }
            .validate(),
            Err(Error::Input)
        );
        let msg = Delivery {
            fact,
            route,
            holder: c.holder,
            generation: 1,
            expires: t.expires,
            instance: w.instance,
        };
        assert!(
            msg.lease()
                != (Delivery {
                    generation: 2,
                    ..msg
                })
                .lease()
        );
        w.stop();
        let end = w.drain_until.get().copied();
        w.stop();
        assert_eq!(end, w.drain_until.get().copied());
        assert_eq!(
            w.check_stop(Request::ClaimMessages(route, c)),
            Err(Error::Busy)
        );
        assert_eq!(
            w.check_stop(Request::RetryMessage(route, fact, 1, NonZeroU16::MIN)),
            Err(Error::Busy)
        );
        assert!(
            w.check_stop(Request::ResolveMessage(msg, Resolution::Record))
                .is_ok()
        );
        assert_eq!(
            w.authorize(Request::ResolveMessage(msg, Resolution::Record)),
            Err(Error::Forbidden)
        );
    }
}
