//! 仅用于独立安装的在办轮次。最后一张赞成票、原记录更新、审计和回执共用一个根事务。
//! 受信宿主必须独立保存送审内容、原序历史、安装原件与连续性依据。没有普通写入或补发入口。
use super::{
    Api, ApiPlan, Attempt, BoundUpdate, Context, Database, Error, History, LocalSource, Principal,
    ReceiptAuthority, ReceiptUpdate, Report, Result, Root, Status, Submission, Target, Trace,
    Transaction, Uuid, Value, Verified, json, lookup_row,
};
use crate::api::{
    input,
    receipt_installation::Installation,
    workflow::{Assignment, Choice, Decision, Qualification, Snapshot, Status as Verdict, Vote},
};

/// 同一个 LocalSource 复核两种权限。不能从原操作写权、历史签署人或核对权推断当前投票权。
pub trait WorkflowAuthority: ReceiptAuthority {
    fn qualification(&self, context: Context, decision: &Decision) -> Option<Qualification>;
    fn inspect_decision(&self, context: Context, decision: &Decision) -> bool;
}

/// 仅由实际送审版本和独立核过的原轮次构造。持有此对象不授予任何实际操作权限。
pub struct Review<'a> {
    root: Root,
    snapshot: Snapshot<'a>,
    pub(super) expected: Value,
}

fn assignment(a: Assignment) -> Value {
    json!({"seat":a.seat.to_string(),"task":a.task.to_string(),"revision":a.revision.to_string(),
        "account":a.account.to_string(),"appointment":a.appointment.map(|v|v.to_string()),
        "person":a.person.map(|v|v.to_string())})
}

fn ticket(d: Decision) -> Value {
    json!({"entry":d.round.entry.to_string(),"seat":d.assignment.seat.to_string(),
        "assignment":assignment(d.assignment),"id":d.id.to_string(),
        "choice":match d.choice { Choice::Approve=>"approve",Choice::Reject=>"reject" }})
}

fn evidence(v: &Vote) -> Value {
    let mut t = ticket(v.decision);
    t["path"] = json!(v.qualification.path.to_string());
    t["revision"] = json!(v.qualification.revision.to_string());
    t
}

impl<'a> Review<'a> {
    pub fn prepare(
        plan: &mut ApiPlan,
        root: Root,
        body: &str,
        snapshot: Snapshot<'a>,
    ) -> Result<Self> {
        let bound = BoundUpdate::bind_receipt(plan, root)?;
        Self::from_bound(&bound, body, snapshot)
    }

    fn from_bound(bound: &BoundUpdate<'_, ()>, body: &str, snapshot: Snapshot<'a>) -> Result<Self> {
        snapshot.check_open()?;
        if body.len() > bound.max_bytes {
            return Err(Error::Limit);
        }
        let mut trace = Trace::start(bound.build_id, &bound.op.id);
        let batch = input::split(&bound.op.action, body, &mut trace)?;
        if batch.rows.len() != 1 {
            return Err(Error::Input);
        }
        // 此处仅规范化受信原件。实际执行仍逐列检查本次主体的完整写入路径。
        let (groups, _) =
            bound
                .update
                .group_changes(bound.command, &batch.rows, &mut trace, |_, _, _| Ok(()))?;
        let (mask, changes) = groups.first_key_value().ok_or(Error::Input)?;
        let [row] = changes.as_slice() else {
            return Err(Error::Input);
        };
        let r = snapshot.round;
        if row.index != 0 || row.key != r.record || row.version != r.submission_version {
            return Err(Error::Conflict);
        }
        let columns = mask
            .iter()
            .map(|&i| &bound.update.columns[i].id)
            .collect::<Vec<_>>();
        let root = bound.root;
        let scope = root.scope;
        let mut expected = json!({
            "proposal":{
                "root":[scope.environment.to_string(),scope.application.to_string(),scope.domain.to_string(),root.operation.to_string()],
                "build":bound.build_id,
                "definition":r.definition.to_string(),"definitionVersion":r.definition_version.to_string(),
                "instance":r.instance.to_string(),"branch":r.branch.to_string(),"node":r.node.to_string(),
                "entry":r.entry.to_string(),"record":r.record.to_string(),"version":r.submission_version.to_string(),
                "seats":r.quorum.seats,"approvals":r.quorum.approvals,"people":r.quorum.people,
                "update":{"build":bound.build_id,"model":bound.update.model.id,
                    "normalization":super::super::intent::NORMALIZATION,
                    "digest":bound.content_digest(&groups)?,"rows":[[row.key.to_string(),columns]]}
            },
            "seats":snapshot.seats.iter().map(|s|assignment(s.assignment)).collect::<Vec<_>>(),
            "votes":snapshot.history.iter().map(evidence).collect::<Vec<_>>()
        });
        // 约定按对象键排序，席位与决定数组各自保留原序。
        expected.sort_all_objects();
        Ok(Self {
            root,
            snapshot,
            expected,
        })
    }

    fn verify(&self, approved: &str) -> Result<()> {
        if nowui_ir::digest(&self.expected).map_err(|_| Error::Plan)? != approved {
            return Err(Error::Protection);
        }
        Ok(())
    }

    fn check_actor(&self, c: Context, d: Decision) -> Result<()> {
        let Principal::Login {
            subject,
            appointment,
            ..
        } = c.principal
        else {
            return Err(Error::Forbidden);
        };
        if c.root != self.root
            || d.round != self.snapshot.round
            || d.id.is_nil()
            || d.choice != Choice::Approve
            || subject != d.assignment.account
            || appointment != d.assignment.appointment
            || !self
                .snapshot
                .seats
                .iter()
                .any(|s| s.assignment == d.assignment && s.accepted.is_none())
        {
            return Err(Error::Forbidden);
        }
        Ok(())
    }
}

/// 只在原所有者初始化空模式的同一事务装入受信送审原件。不能给旧回执补记决定。
/// approved 必须来自独立保存的原送审依据，覆盖原内容摘要、轮次、席位和有序原票。
pub async fn initialize(
    api: &Api,
    owner: Database,
    fixtures: &str,
    epoch: Uuid,
    review: &Review<'_>,
    approved: &str,
) -> Result<String> {
    review.verify(approved)?;
    if epoch.is_nil()
        || api.collection_version.is_some()
        || api.plan.build_id.as_bytes() != review.root.build_id
    {
        return Err(Error::Plan);
    }
    api.plan
        .clone()
        .verify_build_id()
        .map_err(|_| Error::Plan)?;
    let install = Installation {
        ddl: api.receipt_sql(epoch, true),
        review: Some(&review.expected),
    };
    api.initialize_schema(fixtures, Some(owner), Some(install))
        .await?
        .ok_or(Error::Protection)
}

pub struct WorkflowUpdate<'a, A> {
    receipt: ReceiptUpdate<'a, A>,
    review: &'a Review<'a>,
}

/// 只有查实原决定和同一尝试已共同提交，才交付从零开始的持久化决定序。
pub struct Resolution {
    pub receipt: Status,
    pub accepted: Option<(Uuid, usize)>,
}

impl<'a, A: WorkflowAuthority> WorkflowUpdate<'a, A> {
    /// 按首次装入的同一份受信依据重开。安装与历史批准另核，不能从待查目标补造。
    pub fn bind(
        plan: &'a mut ApiPlan,
        review: &'a Review<'a>,
        approved: &str,
        source: &'a LocalSource<A>,
        database: Database,
        history: History,
    ) -> Result<Self> {
        review.verify(approved)?;
        let receipt = ReceiptUpdate::bind(plan, review.root, source, database, history)?;
        Ok(Self { receipt, review })
    }
    pub async fn refresh(&self) -> Result<Report> {
        // 已经核准普通表并不代表轮次原件正确。受信宿主不得沿用失配的安装。
        let report = self.receipt.refresh().await?;
        let host = &self.receipt.host;
        let mut trace = Trace::start(host.bound.build_id, &host.bound.op.id);
        let admission = host.api.authorize(host.bound.op, &mut trace).await?;
        let mut conn = admission.acquire(&host.api.pool, &mut trace).await?;
        let ok = lookup_row(
            conn.client(),
            &self.receipt.history,
            "verifyReview",
            &[],
            host.bound.build_id,
            &self.review.expected,
        )
        .await?;
        conn.release();
        if ok != "ok" {
            return Err(Error::Protection);
        }
        admission.check(&mut trace)?;
        Ok(report)
    }

    pub async fn check_installation(&self, owner: &Database, expected: &str) -> Result<()> {
        let host = &self.receipt.host;
        super::verify_installation(
            &host.api,
            host.bound.op,
            &self.receipt.history,
            owner,
            expected,
            true,
        )
        .await
    }
    /// 仅接受能在本轮直接通过并使一项原记录生效的末票。投票身份与原更新意图键分别核对。
    pub async fn approve(
        &self,
        request: A::Request,
        key: Uuid,
        vote: Vote,
        body: &str,
        trace: &mut Trace,
    ) -> Result<()> {
        let submission = Submission {
            key,
            history: &self.receipt.history,
            recovery: A::recovery,
            ballot: Some(Ballot {
                review: self.review,
                vote,
                qualify: A::qualification,
            }),
        };
        self.receipt
            .host
            .execute_inner(request, body, trace, Some(submission))
            .await
    }
    pub async fn lookup(
        &self,
        request: A::Request,
        key: Uuid,
        decision: Decision,
        trace: &mut Trace,
    ) -> Result<Resolution> {
        let read = Inspection {
            review: self.review,
            decision,
            allows: A::inspect_decision,
        };
        let receipt = self
            .receipt
            .lookup_for(request, key, trace, None, Some(read))
            .await?;
        let accepted = (receipt == Status::Committed)
            .then_some((decision.id, self.review.snapshot.history.len()));
        Ok(Resolution { receipt, accepted })
    }
}

pub(in crate::api::write::authorization) struct Ballot<'a, A> {
    review: &'a Review<'a>,
    vote: Vote,
    qualify: fn(&A, Context, &Decision) -> Option<Qualification>,
}

impl<A> Ballot<'_, A> {
    pub(super) fn check(&self, a: &A, c: Context) -> Result<()> {
        self.review.check_actor(c, self.vote.decision)?;
        if (self.qualify)(a, c, &self.vote.decision) != Some(self.vote.qualification) {
            return Err(Error::Forbidden);
        }
        Ok(())
    }
    fn verify_final(&self) -> Result<()> {
        let result = self
            .review
            .snapshot
            .decide(self.vote.decision, self.vote.qualification)?;
        if result.status != Verdict::Approved {
            return Err(Error::Conflict);
        }
        Ok(())
    }
    pub(super) fn attach(&self, binding: &mut Value, targets: &[Target]) -> Result<()> {
        let [t] = targets else {
            return Err(Error::Input);
        };
        let round = self.review.snapshot.round;
        if t.index != 0
            || t.key != round.record
            || t.version != round.submission_version
            || *binding != self.review.expected["proposal"]["update"]
        {
            return Err(Error::Conflict);
        }
        self.verify_final()?;
        binding["decision"] = ticket(self.vote.decision);
        Ok(())
    }
    pub(in crate::api::write::authorization) async fn lock(
        &self,
        tx: &Transaction<'_>,
        a: &Attempt,
    ) -> Result<()> {
        let state: Value = tx
            .query_one(
                super::CALL,
                &[
                    &a.epoch,
                    &"lockVote",
                    &a.original,
                    &a.holder,
                    &a.attempt,
                    &self.review.expected,
                    &a.build_id,
                ],
            )
            .await?
            .try_get(0)?;
        if state == "conflict" {
            return Err(Error::Conflict);
        }
        if state != "ok" {
            return Err(Error::Protection);
        }
        // 固定函数已在锁内逐项比对实际席位、决定原序及送审内容，才可用同一份原件裁决。
        self.verify_final()
    }
}

impl<A> Submission<'_, A> {
    pub(in crate::api::write::authorization) async fn commit_update(
        &self,
        tx: &Transaction<'_>,
        a: &Attempt,
        mut audit: Value,
    ) -> Result<()> {
        let action = if let Some(ballot) = &self.ballot {
            audit["vote"] = evidence(&ballot.vote);
            "commitVote"
        } else {
            "commitAudit"
        };
        a.finish(tx, action, &audit).await
    }
}

pub(super) struct Inspection<'a, A> {
    pub(super) review: &'a Review<'a>,
    decision: Decision,
    allows: fn(&A, Context, &Decision) -> bool,
}

impl<A> Inspection<'_, A> {
    pub(super) fn check(&self, a: &A, proof: &Verified) -> Result<Value> {
        self.review.check_actor(proof.context, self.decision)?;
        if !(self.allows)(a, proof.context, &self.decision) {
            return Err(Error::Forbidden);
        }
        let mut resources = self.review.expected["proposal"]["update"].clone();
        resources
            .as_object_mut()
            .ok_or(Error::Protection)?
            .remove("digest");
        resources["appointment"] = json!(
            self.decision
                .assignment
                .appointment
                .map(|id| id.to_string())
        );
        Ok(resources)
    }

    pub(super) fn match_original(&self, row: &Value, expected_scope: &Value) -> Result<()> {
        if row == "unknown" {
            return Ok(());
        }
        if row["decision"] != ticket(self.decision) || &row["scope"] != expected_scope {
            return Err(Error::Forbidden);
        }
        let expected = if row["state"] == "committed" {
            json!(self.review.snapshot.history.len())
        } else {
            Value::Null
        };
        if row.get("position") != Some(&expected) {
            return Err(Error::Protection);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
