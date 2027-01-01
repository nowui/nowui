//! 一个渠道账号在一个有效期内的投递额度。只接收已登记的目标引用。
//! 宿主先按实际副本划分互不重叠的份额。重启不得重新领取已分配的额度。
use super::{Error, Result, capacity, input::MAX_ITEMS};
use crate::{BatchExecutor, BatchLimits, batch::Reservation};
use std::{collections::BTreeSet, sync::Mutex, time::SystemTime};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Verification,
    Reminder,
    Bulk,
}

/// 不同渠道绑定、用途、模板、语言或不能共发的内容分别计一次调用。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Group {
    pub account: Uuid,
    pub class: Class,
    pub binding: Uuid,
    pub purpose: Uuid,
    pub template: Uuid,
    pub language: Uuid,
    pub content: Uuid,
}

pub struct Target {
    pub group: Group,
    pub attempt: Uuid,
    pub accepted_at: SystemTime,
    /// 取原动作、当前目标资格和渠道批准的最早截止。
    pub until: SystemTime,
    pub bytes: usize,
    pub units: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Quota {
    pub calls: usize,
    pub targets: usize,
    pub units: usize,
    pub bytes: usize,
}

impl Quota {
    fn subtract(self, cost: Self) -> Option<Self> {
        Some(Self {
            calls: self.calls.checked_sub(cost.calls)?,
            targets: self.targets.checked_sub(cost.targets)?,
            units: self.units.checked_sub(cost.units)?,
            bytes: self.bytes.checked_sub(cost.bytes)?,
        })
    }
}

pub struct Account {
    id: Uuid,
    until: SystemTime,
    remaining: Quota,
    slots: usize,
    in_flight_bytes: usize,
}

impl Account {
    pub fn new(
        id: Uuid,
        until: SystemTime,
        quota: Quota,
        slots: usize,
        in_flight_bytes: usize,
    ) -> Result<Self> {
        if id.is_nil() || until <= SystemTime::now() || slots == 0 || in_flight_bytes == 0 {
            return Err(Error::Plan);
        }
        Ok(Self {
            id,
            until,
            remaining: quota,
            slots,
            in_flight_bytes,
        })
    }

    /// 同时分配上游额度和在途容量。慢渠道不能挤占其他用途的份额。
    pub fn allocate(&mut self, class: Class, quota: Quota, limits: BatchLimits) -> Result<Channel> {
        if limits.max_items > MAX_ITEMS || (class == Class::Verification && limits.max_items != 1) {
            return Err(Error::Plan);
        }
        let executor = BatchExecutor::new(limits).map_err(|_| Error::Plan)?;
        let slots = self
            .slots
            .checked_sub(limits.max_concurrent_batches)
            .ok_or(Error::Limit)?;
        let bytes = self
            .in_flight_bytes
            .checked_sub(limits.max_in_flight_bytes)
            .ok_or(Error::Limit)?;
        self.remaining = self.remaining.subtract(quota).ok_or(Error::Limit)?;
        self.slots = slots;
        self.in_flight_bytes = bytes;
        Ok(Channel {
            account: self.id,
            until: self.until,
            class,
            remaining: Mutex::new(quota),
            limits,
            executor,
        })
    }
}

pub struct Channel {
    account: Uuid,
    class: Class,
    until: SystemTime,
    remaining: Mutex<Quota>,
    limits: BatchLimits,
    executor: BatchExecutor,
}

/// 持有到本次传输实际结束。归还在途槽和字节，不返还已扣的渠道配额。
#[must_use]
pub struct Batch<'a> {
    _reservation: Reservation<'a>,
    targets: &'a [Target],
    cost: Quota,
    oldest: SystemTime,
    until: SystemTime,
}

impl Batch<'_> {
    pub fn targets(&self) -> &[Target] {
        self.targets
    }

    pub fn cost(&self) -> Quota {
        self.cost
    }

    pub fn oldest(&self) -> SystemTime {
        self.oldest
    }

    pub fn until(&self) -> SystemTime {
        self.until
    }
}

impl Channel {
    pub fn remaining(&self) -> Result<Quota> {
        self.remaining
            .lock()
            .map(|q| *q)
            .map_err(|_| Error::Protection)
    }

    /// 输入为一小段已复核的待投目标，保持原次序。只取同组且付得起的前缀。
    /// 宿主按原尝试排他交接，实发前还须复核当前资格。配额不足时停止领取。
    pub fn admit<'a>(&'a self, pending: &'a [Target]) -> Result<Batch<'a>> {
        let first = pending.first().ok_or(Error::Input)?;
        let group = first.group;
        if group.account != self.account
            || group.class != self.class
            || [
                group.binding,
                group.purpose,
                group.template,
                group.language,
                group.content,
            ]
            .iter()
            .any(Uuid::is_nil)
        {
            return Err(Error::Forbidden);
        }
        if pending.len() > MAX_ITEMS {
            return Err(Error::Limit);
        }
        let mut available = self.remaining.lock().map_err(|_| Error::Protection)?;
        if available.calls == 0 {
            return Err(Error::Limit);
        }
        let now = SystemTime::now();
        let mut oldest = first.accepted_at;
        let mut until = self.until;
        let mut attempts = BTreeSet::new();
        let mut cost = Quota {
            calls: 1,
            targets: 0,
            units: 0,
            bytes: 0,
        };
        for item in pending.iter().take(self.limits.max_items) {
            if item.group != group {
                break;
            }
            if item.bytes > self.limits.max_bytes - cost.bytes
                || item.bytes > available.bytes - cost.bytes
                || item.units > available.units - cost.units
                || cost.targets == available.targets
            {
                break;
            }
            if item.attempt.is_nil() || !attempts.insert(item.attempt) || item.bytes == 0 {
                return Err(Error::Input);
            }
            oldest = oldest.min(item.accepted_at);
            until = until.min(item.until);
            if item.accepted_at > now || until <= now {
                return Err(Error::Forbidden);
            }
            cost.targets += 1;
            cost.bytes += item.bytes;
            cost.units += item.units;
        }
        if cost.targets == 0 {
            return Err(Error::Limit);
        }
        let remaining = available.subtract(cost).ok_or(Error::Limit)?;
        let permit = capacity::admit(&self.executor, cost.bytes)?;
        if SystemTime::now() >= until {
            return Err(Error::Forbidden);
        }
        *available = remaining;
        Ok(Batch {
            _reservation: permit,
            targets: &pending[..cost.targets],
            cost,
            oldest,
            until,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn group() -> Group {
        Group {
            account: Uuid::new_v4(),
            class: Class::Reminder,
            binding: Uuid::new_v4(),
            purpose: Uuid::new_v4(),
            template: Uuid::new_v4(),
            language: Uuid::new_v4(),
            content: Uuid::new_v4(),
        }
    }

    #[test]
    fn slow_batch_keeps_its_slot_and_cannot_borrow_reserved_quota() {
        let g = group();
        let start = SystemTime::now();
        let until = start + Duration::from_secs(60);
        let item = |group| Target {
            group,
            attempt: Uuid::new_v4(),
            accepted_at: start,
            until,
            bytes: 2,
            units: 1,
        };
        let limits = BatchLimits {
            max_items: 2,
            max_bytes: 4,
            max_concurrent_batches: 1,
            max_in_flight_bytes: 4,
        };
        let all = Quota {
            calls: 3,
            targets: 4,
            units: 4,
            bytes: 8,
        };
        let single = Quota {
            calls: 1,
            targets: 1,
            units: 1,
            bytes: 2,
        };
        let mut account = Account::new(g.account, until, all, 2, 8).unwrap();
        let regular = account
            .allocate(g.class, all.subtract(single).unwrap(), limits)
            .unwrap();
        assert!(account.allocate(Class::Bulk, all, limits).is_err());
        let code = account
            .allocate(
                Class::Verification,
                single,
                BatchLimits {
                    max_items: 1,
                    ..limits
                },
            )
            .unwrap();

        let targets = [
            item(g),
            item(Group {
                language: Uuid::new_v4(),
                ..g
            }),
        ];
        let slow = regular.admit(&targets).unwrap();
        assert_eq!(slow.cost(), single);
        assert!(matches!(regular.admit(&targets[1..]), Err(Error::Busy)));
        let codes = [item(Group {
            class: Class::Verification,
            ..g
        })];
        drop(code.admit(&codes).unwrap());
        assert!(matches!(code.admit(&codes), Err(Error::Limit)));
        drop(slow);
        assert_eq!(regular.admit(&targets[1..]).unwrap().cost(), single);
    }
}
