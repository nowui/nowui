use super::{Daily, Error, Fold, MAX_ITEMS, Result};
use crate::api::{
    MAX_REQUEST_BYTES,
    worker::{Authority, Identity, Lane, Request, Task, Worker, registration_size},
};
use std::{
    collections::BTreeSet,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

/// 受信宿主保留完整原件。每个触发点都使用同一修订的原项顺序和分段合同。
pub struct Plan {
    pub daily: Daily,
    pub lane: Lane,
    pub items: Vec<Uuid>,
    pub segment: u16,
    pub allow_reject: bool,
}

pub struct Trigger {
    pub at_micros: i64,
    pub task: Identity,
}

pub struct Dispatch {
    pub triggered: Vec<Trigger>,
    pub through_micros: Option<i64>,
    pub more: bool,
}

pub struct Registered {
    pub trigger: Trigger,
    pub registered_at: SystemTime,
    /// 首个已确认交接的代次在库内记录的开始时刻。旧安装或尚未开始时缺省。
    pub first_started_at: Option<SystemTime>,
    /// 首段已提交的本地记录语句何时开始。缺失时无法确认是否尝试过。
    pub first_effect_started_at: Option<SystemTime>,
}

pub struct History {
    pub through_micros: Option<i64>,
    pub triggered: Vec<Registered>,
}

impl Plan {
    fn task(&self, id: Uuid, at: i64) -> Result<Task> {
        let duration = Duration::from_micros(u64::try_from(at).map_err(|_| Error::Plan)?);
        Ok(Task {
            identity: Identity {
                id,
                lane: self.lane,
            },
            due: UNIX_EPOCH.checked_add(duration).ok_or(Error::Plan)?,
            items: self.items.clone(),
            segment: self.segment,
            allow_reject: self.allow_reject,
        })
    }

    // 验证和预算在取连接前完成。仅调度候选可去重，任务原项必须保序。
    fn contract(&self) -> Result<(String, usize)> {
        let d = &self.daily;
        if d.from_micros < 0 || self.items.len() > 4096 {
            return Err(Error::Plan);
        }
        d.prepare()?;
        let size = registration_size(&[self.task(d.revision, d.from_micros)?])?;
        let times: BTreeSet<_> = d.times.iter().map(|t| (t.hour, t.minute)).collect();
        let fold = match d.fold {
            Fold::Earlier => "earlier",
            Fold::Later => "later",
            Fold::Both => "both",
        };
        let digest = nowui_ir::digest(&(
            "daily-minute-skip-catchup",
            d.plan.as_bytes(),
            d.revision.as_bytes(),
            d.from_micros,
            d.until_micros,
            &d.zone,
            &d.rules,
            fold,
            times,
            self.lane.source_revision.as_bytes(),
            self.lane.mapping_revision.as_bytes(),
            self.lane.shard,
            self.segment,
            self.allow_reject,
            self.items.iter().map(Uuid::as_bytes).collect::<Vec<_>>(),
        ))
        .map_err(|_| Error::Plan)?;
        Ok((digest, size))
    }
}

impl<A: Authority> Worker<A> {
    /// 同一计划的修订区间不能重叠。先串行化定义，再从新快照查相邻区间。
    pub async fn define_schedule(&self, plan: &Plan) -> Result<()> {
        let d = &plan.daily;
        let (contract, size) = plan.contract()?;
        self.write(size, Request::Define(plan), async |tx| {
            // 事务锁按计划串行，哈希碰撞只增加等待。后续查重仍用完整身份。
            let row = tx
                .query_one(
                    "SELECT pg_advisory_xact_lock(1314212179,hashtext($1::uuid::text)),
                    current_setting('transaction_isolation') = 'read committed'",
                    &[&d.plan],
                )
                .await?;
            if !row.try_get::<_, bool>(1)? {
                return Err(Error::Protection);
            }
            let n = tx
                .execute(
                    include_str!("define.sql"),
                    &[
                        &d.plan,
                        &d.revision,
                        &d.from_micros,
                        &d.until_micros,
                        &contract,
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

    /// 使用数据库时钟。两个副本带同一旧游标竞争时，后到者须重读已确认位置。
    pub async fn dispatch(
        &self,
        plan: &Plan,
        expected: Option<i64>,
        limit: usize,
    ) -> Result<Dispatch> {
        if !(1..=MAX_ITEMS).contains(&limit) {
            return Err(Error::Limit);
        }
        let d = &plan.daily;
        let (contract, size) = plan.contract()?;
        let per_task = size + 96;
        let limit = limit.min(MAX_REQUEST_BYTES / per_task);
        let request = Request::Dispatch(plan);
        self.write(per_task * limit, request, async |tx| {
            tx.query_opt(
                "SELECT revision FROM __nowui_schedule
                 WHERE plan=$1 AND revision=$2 AND contract=$3 AND through_us IS NOT DISTINCT FROM $4
                 FOR UPDATE",
                &[&d.plan, &d.revision, &contract, &expected],
            ).await?.ok_or(Error::Conflict)?;
            self.authorize(request)?;
            let now: i64 = tx.query_one(
                "SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint", &[]
            ).await?.try_get(0)?;
            let window = d.preview(expected, now, limit)?;
            let tasks = window.triggers.iter()
                .map(|&at| plan.task(Uuid::new_v4(), at))
                .collect::<Result<Vec<_>>>()?;
            if !tasks.is_empty() {
                self.register_in(tx, &tasks).await?;
            }
            if window.through_micros != expected {
                let ids: Vec<_> = tasks.iter().map(|t| t.identity.id).collect();
                let n = tx.execute(
                    include_str!("dispatch.sql"),
                    &[&d.plan, &d.revision, &window.triggers, &ids, &window.through_micros, &expected],
                ).await?;
                if n != 1 {
                    return Err(Error::Conflict);
                }
            }
            if !tasks.is_empty() {
                self.authorize(Request::Register(&tasks))?;
            }
            let triggered = window.triggers.into_iter().zip(tasks)
                .map(|(at_micros, t)| Trigger { at_micros, task: t.identity }).collect();
            Ok(Dispatch {
                triggered,
                through_micros: window.through_micros,
                more: window.more,
            })
        }).await
    }

    /// 确认丢失时只读查原计划和原修订。从该页最后一个实际时刻严格向后继续。
    pub async fn schedule_history(
        &self,
        plan: &Plan,
        after: Option<i64>,
    ) -> Result<Option<History>> {
        let d = &plan.daily;
        let (contract, size) = plan.contract()?;
        self.read(
            size + MAX_ITEMS * 128,
            Request::ReadSchedule(plan),
            async |tx| {
                Ok(tx
                    .query(
                        if self.tracks_starts() {
                            concat!(
                                "WITH history AS (",
                                include_str!("history.sql"),
                                ") SELECT h.*,(SELECT started_at FROM __nowui_start
                                 WHERE task=h.task ORDER BY generation LIMIT 1) AS first_started_at
                                 FROM history h ORDER BY h.at_us"
                            )
                        } else {
                            include_str!("history.sql")
                        },
                        &[
                            &d.plan,
                            &d.revision,
                            &after.unwrap_or(-1),
                            &plan.lane.source_revision,
                            &plan.lane.mapping_revision,
                            &plan.lane.shard,
                            &plan.items,
                            &i32::from(plan.segment),
                            &plan.allow_reject,
                        ],
                    )
                    .await?)
            },
            |rows| {
                let Some(first) = rows.first() else {
                    return Ok(None);
                };
                let through_micros: Option<i64> = first.try_get(0)?;
                if first.try_get::<_, &str>(1)? != contract {
                    return Err(Error::Conflict);
                }
                let mut triggered = Vec::new();
                for row in rows {
                    if let Some(at_micros) = row.try_get::<_, Option<i64>>(2)? {
                        if through_micros.is_none_or(|last| at_micros > last)
                            || at_micros < d.from_micros
                            || !row.try_get::<_, bool>("matches")?
                        {
                            return Err(Error::Protection);
                        }
                        let task = Identity {
                            id: row.try_get(3)?,
                            lane: plan.lane,
                        };
                        triggered.push(Registered {
                            trigger: Trigger { at_micros, task },
                            registered_at: row.try_get("registered_at")?,
                            first_started_at: if self.tracks_starts() {
                                row.try_get("first_started_at")?
                            } else {
                                None
                            },
                            first_effect_started_at: row.try_get("started_at")?,
                        });
                    }
                }
                Ok(Some(History {
                    through_micros,
                    triggered,
                }))
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::schedule::{Minute, RULES};

    #[test]
    fn only_candidate_times_are_a_set() {
        let mut plan = Plan {
            daily: Daily {
                plan: Uuid::new_v4(),
                revision: Uuid::new_v4(),
                from_micros: 0,
                until_micros: 1,
                zone: "Etc/UTC".into(),
                rules: RULES.into(),
                fold: Fold::Both,
                times: vec![Minute { hour: 1, minute: 0 }, Minute { hour: 0, minute: 0 }],
            },
            lane: Lane {
                source_revision: Uuid::new_v4(),
                mapping_revision: Uuid::new_v4(),
                shard: 0,
            },
            items: vec![Uuid::new_v4(), Uuid::new_v4()],
            segment: 1,
            allow_reject: false,
        };
        let original = plan.contract().unwrap();
        plan.daily.times.reverse();
        plan.daily.times.push(plan.daily.times[0]);
        assert_eq!(plan.contract().unwrap(), original);
        plan.items.reverse();
        assert_ne!(plan.contract().unwrap(), original);
        plan.items[0] = plan.items[1];
        assert_eq!(plan.contract(), Err(Error::Input));
    }
}
