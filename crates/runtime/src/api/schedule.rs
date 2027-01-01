//! 按地区当地时间每天触发。精度为分钟，跳过不存在的当地时刻，停机后逐点补跑。
//! 修订区间左闭右开。所有持久时间均为 Unix 微秒，不能用当地显示值作唯一键。
mod registration;
pub use registration::{Dispatch, History, Plan, Registered, Trigger};

use super::{Error, Result, input::MAX_ITEMS};
use jiff::{
    Timestamp,
    civil::Time,
    tz::{AmbiguousOffset, Offset, TimeZone},
};
use std::collections::BTreeSet;
use uuid::Uuid;

pub use jiff_tzdb::VERSION as RULES;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Fold {
    Earlier,
    Later,
    Both,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Minute {
    pub hour: i8,
    pub minute: i8,
}

pub struct Daily {
    pub plan: Uuid,
    pub revision: Uuid,
    pub from_micros: i64,
    pub until_micros: i64,
    pub zone: String,
    pub rules: String,
    pub fold: Fold,
    pub times: Vec<Minute>,
}

/// 到 through_micros 为止（含）没有遗漏触发点。more 表示本轮仍有未查区间。
#[derive(Debug, PartialEq, Eq)]
pub struct Window {
    pub triggers: Vec<i64>,
    pub through_micros: Option<i64>,
    pub more: bool,
}

fn instant(micros: i64) -> Result<Timestamp> {
    Timestamp::from_microsecond(micros).map_err(|_| Error::Plan)
}

impl Daily {
    fn prepare(&self) -> Result<(TimeZone, Vec<Time>)> {
        if self.plan.is_nil()
            || self.revision.is_nil()
            || self.from_micros >= self.until_micros
            || self.times.is_empty()
            || self.times.len() > 32
            || self.zone.len() > 128
            || self.rules != RULES
        {
            return Err(Error::Plan);
        }
        instant(self.from_micros)?;
        instant(self.until_micros)?;
        let (name, data) = jiff_tzdb::get(&self.zone)
            .filter(|(name, _)| *name == self.zone)
            .ok_or(Error::Plan)?;
        let zone = TimeZone::tzif(name, data).map_err(|_| Error::Plan)?;
        let times = self
            .times
            .iter()
            .map(|t| Time::new(t.hour, t.minute, 0, 0).map_err(|_| Error::Plan))
            .collect::<Result<Vec<_>>>()?;
        Ok((zone, times))
    }

    /// 同一修订的候选共用起点，按实际瞬时去重后再限量。
    /// 预览不推进进度。持久游标只能随同批任务一起提交。
    pub fn preview(&self, through: Option<i64>, now: i64, limit: usize) -> Result<Window> {
        let (zone, times) = self.prepare()?;
        if !(1..=MAX_ITEMS).contains(&limit) {
            return Err(Error::Limit);
        }
        let start = match through {
            None => self.from_micros,
            Some(at) if (self.from_micros..self.until_micros).contains(&at) => at + 1,
            Some(_) => return Err(Error::Conflict),
        };
        let end = now.min(self.until_micros - 1);
        if start > end {
            return Ok(Window {
                triggers: vec![],
                through_micros: through,
                more: false,
            });
        }
        // 每轮只查一个 UTC 日的长度。用偏移上下界包住所有可能的当地日期，
        // 包括日期线两侧，不能假定日长固定或只看起止两点的实际偏移。
        let upper = end.min(start + 86_400_000_000 - 1);
        let mut date = Offset::MIN.to_datetime(instant(start)?).date();
        let last = Offset::MAX.to_datetime(instant(upper)?).date();
        let mut points = BTreeSet::new();
        loop {
            for &time in &times {
                let local = date.to_datetime(time);
                let offsets = zone.to_ambiguous_timestamp(local).offset();
                let mut add = |offset: Offset| {
                    // 外扩的邻日可能越过时间库边界。这样的候选必在已验证窗口之外。
                    if let Ok(at) = offset.to_timestamp(local)
                        && (start..=upper).contains(&at.as_microsecond())
                    {
                        points.insert(at.as_microsecond());
                    }
                };
                match offsets {
                    AmbiguousOffset::Gap { .. } => continue,
                    AmbiguousOffset::Unambiguous { offset } => add(offset),
                    AmbiguousOffset::Fold { before, after } => {
                        if self.fold != Fold::Later {
                            add(before);
                        }
                        if self.fold != Fold::Earlier {
                            add(after);
                        }
                    }
                }
            }
            if date == last {
                break;
            }
            date = date.tomorrow().map_err(|_| Error::Plan)?;
        }
        let through = if points.len() > limit {
            points.iter().nth(limit - 1).copied().ok_or(Error::Plan)?
        } else {
            upper
        };
        Ok(Window {
            triggers: points.into_iter().take(limit).collect(),
            through_micros: Some(through),
            more: through < end,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn us(text: &str) -> i64 {
        text.parse::<Timestamp>().unwrap().as_microsecond()
    }

    fn daily(start: &str, end: &str) -> Daily {
        Daily {
            plan: Uuid::new_v4(),
            revision: Uuid::new_v4(),
            from_micros: us(start),
            until_micros: us(end),
            zone: "America/New_York".into(),
            rules: RULES.into(),
            fold: Fold::Both,
            times: vec![Minute {
                hour: 1,
                minute: 30,
            }],
        }
    }

    #[test]
    fn two_instants_at_one_local_minute_have_distinct_owners() {
        let mut plan = daily("2026-11-01T05:30Z", "2026-11-01T08:00Z");
        let end = us("2026-11-01T07:00Z");
        let first = plan.from_micros;
        let second = us("2026-11-01T06:30Z");
        plan.times.push(plan.times[0]);
        let w = plan.preview(None, end, 1).unwrap();
        assert_eq!(
            w,
            Window {
                triggers: vec![first],
                through_micros: Some(first),
                more: true
            }
        );
        assert_eq!(
            plan.preview(w.through_micros, end, 1).unwrap().triggers,
            [second]
        );
        let boundary = us("2026-11-01T06:00Z");
        plan.until_micros = boundary;
        assert_eq!(plan.preview(None, end, 2).unwrap().triggers, [first]);
        plan.revision = Uuid::new_v4();
        plan.from_micros = boundary;
        plan.until_micros = end;
        assert_eq!(plan.preview(None, end, 2).unwrap().triggers, [second]);
        assert_eq!(plan.preview(w.through_micros, end, 1), Err(Error::Conflict));
    }

    #[test]
    fn skip_missing_minutes_and_keep_the_unsearched_interval() {
        let mut plan = daily("2026-03-08T05:00Z", "2026-03-12T05:00Z");
        plan.times.insert(
            0,
            Minute {
                hour: 2,
                minute: 30,
            },
        );
        let w = plan.preview(None, plan.until_micros, 2).unwrap();
        assert!(w.more);
        assert_eq!(w.triggers, [us("2026-03-08T06:30Z")]);
        plan.times.reverse();
        assert_eq!(plan.preview(None, plan.until_micros, 2).unwrap(), w);
        let next = plan
            .preview(w.through_micros, plan.until_micros, 2)
            .unwrap();
        assert_eq!(
            next.triggers,
            [us("2026-03-09T05:30Z"), us("2026-03-09T06:30Z")]
        );
        plan.rules.clear();
        assert_eq!(
            plan.preview(w.through_micros, plan.until_micros, 2),
            Err(Error::Plan)
        );
    }
}
