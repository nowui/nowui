//! 会签的单票判定。由受信宿主提供本轮完整原件，不能由请求组装资格或补写历史。
use super::{Error, Result, input::MAX_ITEMS};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// 同一版本规则下，赞成席位和不同签署人数须同时达标。只按席位时人数为零。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Quorum {
    pub seats: usize,
    pub approvals: usize,
    pub people: usize,
}

/// 每次进入节点都分配独立轮次。送审依据指向原记录的确切修订。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Round {
    pub definition: Uuid,
    pub definition_version: i64,
    pub instance: Uuid,
    pub branch: Uuid,
    pub node: Uuid,
    pub entry: Uuid,
    pub record: Uuid,
    pub submission_version: i64,
    pub quorum: Quorum,
}

/// 改派即换分配身份，即使重新指派给原持有人也不能沿用旧待办资格。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Assignment {
    pub seat: Uuid,
    pub task: Uuid,
    pub revision: Uuid,
    pub account: Uuid,
    pub appointment: Option<Uuid>,
    pub person: Option<Uuid>,
}

/// 本轮有效席位及已经采纳的原决定。缺少对应原票时不得当作待办。
pub struct Seat {
    pub assignment: Assignment,
    pub accepted: Option<Uuid>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    Approve,
    Reject,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Decision {
    pub id: Uuid,
    pub round: Round,
    pub assignment: Assignment,
    pub choice: Choice,
}

/// 由授权来源按实际任务、持有人与所选用途独立核实的一条完整路径。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Qualification {
    pub round: Round,
    pub assignment: Assignment,
    pub choice: Choice,
    pub revision: Uuid,
    pub path: Uuid,
}

/// 旧票只带签署时的依据，不能代替本次资格。这里只接受同轮同修订同分配的原票。
#[derive(Clone, Copy)]
pub struct Vote {
    pub decision: Decision,
    pub qualification: Qualification,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Status {
    Pending,
    Approved,
    Rejected,
}

pub struct Assessment {
    pub vote: Vote,
    pub status: Status,
    /// 按决定顺序保留每张赞成票的决定身份。
    pub approvals: Vec<Uuid>,
    /// 按人数计时，保留每位人员首次赞成的决定身份。
    pub first_by_person: Vec<Uuid>,
}

/// 是否仍可接收决定由原定义与实例现状确定。未完成的席位不得代替此判断。
pub struct Snapshot<'a> {
    pub round: Round,
    pub accepting: bool,
    pub seats: &'a [Seat],
    pub history: &'a [Vote],
}

impl Snapshot<'_> {
    fn seats_by_id(&self) -> Result<HashMap<Uuid, &Seat>> {
        if !self.accepting {
            return Err(Error::Conflict);
        }
        let seats = self.seats;
        let history = self.history;
        let round = self.round;
        let rule = round.quorum;
        if seats.len() > MAX_ITEMS || history.len() > MAX_ITEMS || rule.seats > MAX_ITEMS {
            return Err(Error::Limit);
        }
        if round.definition_version < 1
            || round.submission_version < 1
            || [
                round.definition,
                round.instance,
                round.branch,
                round.node,
                round.entry,
                round.record,
            ]
            .iter()
            .any(Uuid::is_nil)
            || rule.seats != seats.len()
            || !(1..=rule.seats).contains(&rule.approvals)
            || rule.people > rule.seats
        {
            return Err(Error::Protection);
        }

        let mut by_seat = HashMap::new();
        let mut tasks = HashSet::new();
        let mut accounts = HashMap::new();
        let mut appointments = HashMap::new();
        let mut accepted = 0;
        for seat in seats {
            let a = seat.assignment;
            if [a.seat, a.task, a.revision, a.account]
                .iter()
                .any(Uuid::is_nil)
                || a.person.is_some_and(|p| p.is_nil())
                || (rule.people > 0 || a.appointment.is_some()) && a.person.is_none()
                || a.appointment.is_some_and(|id| id.is_nil())
                || by_seat.insert(a.seat, seat).is_some()
                || !tasks.insert(a.task)
            {
                return Err(Error::Protection);
            }
            // 指定账号而不计人数时允许省略人员，不能把缺省解释成另一位签署人。
            if let Some(person) = a.person {
                if accounts
                    .insert(a.account, person)
                    .is_some_and(|p| p != person)
                {
                    return Err(Error::Protection);
                }
                if let Some(job) = a.appointment
                    && appointments
                        .insert(job, person)
                        .is_some_and(|p| p != person)
                {
                    return Err(Error::Protection);
                }
            }
            accepted += usize::from(seat.accepted.is_some());
        }
        if accepted != history.len() {
            return Err(Error::Protection);
        }

        Ok(by_seat)
    }

    /// 只判定当前仍开放的轮次。每批至多 100 席，历史须按原决定顺序提供。
    /// 根事务须先保护原记录和实例，重读本轮席位、原票、送审修订并复核当前资格。
    /// 此结果不证明持锁、授权或提交，也不代表原记录已经生效。
    pub fn decide(&self, next: Decision, current: Qualification) -> Result<Assessment> {
        let vote = Vote {
            decision: next,
            qualification: current,
        };
        let (status, approvals, first_by_person) = self.tally(Some(vote))?;
        Ok(Assessment {
            vote,
            status,
            approvals,
            first_by_person,
        })
    }

    #[cfg(feature = "security-openssl")]
    pub(super) fn check_open(&self) -> Result<()> {
        if self.tally(None)?.0 != Status::Pending {
            return Err(Error::Conflict);
        }
        Ok(())
    }

    fn tally(&self, next: Option<Vote>) -> Result<(Status, Vec<Uuid>, Vec<Uuid>)> {
        let by_seat = self.seats_by_id()?;
        let round = self.round;
        let rule = round.quorum;
        let history = self.history;
        let mut status = Status::Pending;
        let mut approvals = Vec::new();
        let mut first_by_person = Vec::new();
        let mut ids = HashSet::new();
        let mut people = HashSet::new();
        for (index, ballot) in history.iter().chain(next.iter()).enumerate() {
            let d = ballot.decision;
            let a = d.assignment;
            let q = ballot.qualification;
            let prior = index < history.len();
            let conflict = if prior {
                Error::Protection
            } else {
                Error::Conflict
            };
            if status != Status::Pending
                || d.round != round
                || d.id.is_nil()
                || !ids.insert(d.id)
                || !by_seat
                    .get(&a.seat)
                    .is_some_and(|s| s.assignment == a && s.accepted == prior.then_some(d.id))
            {
                return Err(conflict);
            }
            if q.round != round
                || q.choice != d.choice
                || q.assignment != a
                || q.revision.is_nil()
                || q.path.is_nil()
            {
                return Err(if prior {
                    Error::Protection
                } else {
                    Error::Forbidden
                });
            }
            if d.choice == Choice::Approve {
                approvals.push(d.id);
                if rule.people > 0 && people.insert(a.person.ok_or(Error::Protection)?) {
                    first_by_person.push(d.id);
                }
            }
            // 只有当所有剩余席位都赞成且各增加一人也无法达标时才提前否决。
            let left = rule.seats - index - 1;
            if approvals.len() >= rule.approvals && people.len() >= rule.people {
                status = Status::Approved;
            } else if approvals.len() + left < rule.approvals || people.len() + left < rule.people {
                status = Status::Rejected;
            }
        }
        Ok((status, approvals, first_by_person))
    }
}

#[cfg(test)]
mod tests;
