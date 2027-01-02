//! 无输出直接更新及返回父键的创建，各原键至多尝试一次。历史范围由受信宿主独立批准，不能从计划推定。
mod archive;
mod creation;
pub mod workflow;
use super::{
    Authority, BoundUpdate, Context, ControlledUpdate, Error, LocalSource, Principal, Result, Root,
    Trace, Verified, allow, controlled::Target, intent::Intent,
};
use crate::api::{Api, Database, Outcome, Report};
pub use archive::ArchivedLookup;
pub use creation::{ArchivedCreation, ReceiptCreate};
use nowui_ir::ApiPlan;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    time::{Duration, SystemTime},
};
use tokio_postgres::{Client, Transaction};
use uuid::Uuid;

const CALL: &str =
    "SELECT __nowui_receipt($1::uuid,$2::text,$3::uuid[],$4::uuid,$5::uuid,$6::jsonb,$7::text)";

/// 必须来自独立的连续历史批准。恢复缺口、非独占或不能证明时宿主必须返回 None。
#[derive(PartialEq, Eq)]
pub struct History {
    pub target_digest: String,
    pub epoch: Uuid,
}

pub trait ReceiptAuthority: Authority {
    /// 同时核对此主体、任职、根操作当前的独立核对资格。
    fn recovery(&self, context: Context) -> Option<History>;

    /// 另核当前资格与原构建的配对、连续历史及当前读回许可。默认不跨构建。
    fn archived_recovery(&self, _current: Context, _original: Root) -> Option<History> {
        None
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Unknown,
    Accepted,
    Started,
    Committed,
    Terminated,
}

/// 隔离初始化仅支持原有的独立所有者建空模式流程，不能在已有部署中补建历史。
pub async fn initialize(api: &Api, owner: Database, fixtures: &str, epoch: Uuid) -> Result<()> {
    initialize_with_evidence(api, owner, fixtures, epoch)
        .await
        .map(|_| ())
}

/// 仅向可信初始化宿主交付本次安装标识，须独立保存，不能从待迁移目录补录。
pub async fn initialize_with_evidence(
    api: &Api,
    owner: Database,
    fixtures: &str,
    epoch: Uuid,
) -> Result<String> {
    if epoch.is_nil()
        || api.collection_version.is_some()
        || !api.plan.operations.iter().any(|op| {
            matches!(&op.action, nowui_ir::Action::Create(_))
                || matches!(&op.action,nowui_ir::Action::Command(c) if c.recovery.is_some())
        })
    {
        return Err(Error::Plan);
    }
    let install = crate::api::receipt_installation::Installation {
        ddl: api.receipt_sql(epoch, false),
        review: None,
    };
    api.initialize_schema(fixtures, Some(owner), Some(install))
        .await?
        .ok_or(Error::Protection)
}

pub struct ReceiptUpdate<'a, A> {
    host: ControlledUpdate<'a, A>,
    history: History,
}

fn locate(context: Context, key: Uuid) -> Result<Vec<Uuid>> {
    let scope = context.root.scope;
    let Principal::Login { subject, .. } = context.principal else {
        return Err(Error::Forbidden);
    };
    if !nowui_ir::uuid_v4(&key.to_string()) {
        return Err(Error::Input);
    }
    Ok(vec![
        scope.environment,
        scope.application,
        scope.domain,
        subject,
        context.root.operation,
        key,
    ])
}

async fn lookup_row(
    client: &mut Client,
    history: &History,
    action: &str,
    original: &[Uuid],
    build: &str,
    expected: &Value,
) -> Result<Value> {
    let mut read = client.build_transaction().read_only(true);
    if !expected.is_null() {
        // 流程核对跨轮次、决定和回执。固定函数内的各条读取必须观察同一快照。
        read = read.isolation_level(tokio_postgres::IsolationLevel::RepeatableRead);
    }
    let tx = read.start().await?;
    let row: Value = tx
        .query_one(
            CALL,
            &[
                &history.epoch,
                &action,
                &original,
                &None::<Uuid>,
                &None::<Uuid>,
                expected,
                &build,
            ],
        )
        .await?
        .try_get(0)?;
    tx.commit().await?;
    Ok(row)
}

async fn verify_installation(
    api: &Api,
    op: &nowui_ir::Operation,
    history: &History,
    owner: &Database,
    expected: &str,
    joint: bool,
) -> Result<()> {
    if expected.len() != 64
        || !expected
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(Error::Protection);
    }
    let mut trace = Trace::start(&api.plan.build_id, &op.id);
    let admission = api.authorize(op, &mut trace).await?;
    if api.target.observed()? != history.target_digest {
        return Err(Error::Protection);
    }
    let mut client = owner.owner(&api.target).await?;
    let tx = client.build_transaction().read_only(true).start().await?;
    api.target
        .verify_owner_target(tx.client(), owner.user(), false)
        .await?;
    tx.batch_execute(
        "LOCK TABLE __nowui_build, __nowui_receipt_origin, __nowui_receipts IN ACCESS SHARE MODE",
    )
    .await?;
    if joint {
        tx.batch_execute(
            "LOCK TABLE __nowui_round, __nowui_seats, __nowui_votes IN ACCESS SHARE MODE",
        )
        .await?;
    }
    if api.receipt_installation(&tx, joint).await? != expected {
        return Err(Error::Protection);
    }

    api.check_receipt_storage(&tx, history.epoch, joint).await?;
    let current: bool = tx.query_one(
            "SELECT (SELECT count(*)=1 AND bool_and(build_id=$1 AND target=$2) FROM ONLY __nowui_build)
             AND (SELECT count(*)=1 AND bool_and(epoch=$3 AND relation='__nowui_receipts'::regclass
                    AND storage=pg_relation_filenode(relation)) FROM ONLY __nowui_receipt_origin)",
            &[&api.plan.build_id, &history.target_digest, &history.epoch],
        ).await?.try_get(0)?;
    tx.commit().await?;
    if !current {
        return Err(Error::Protection);
    }
    admission.confirm(&mut trace).await?;
    Ok(())
}

impl<'a, A: ReceiptAuthority> ReceiptUpdate<'a, A> {
    pub fn bind(
        plan: &'a mut ApiPlan,
        root: Root,
        source: &'a LocalSource<A>,
        database: Database,
        history: History,
    ) -> Result<Self> {
        if history.epoch.is_nil() || history.target_digest.len() != 64 {
            return Err(Error::Protection);
        }
        let owned = plan.clone();
        let bound = BoundUpdate::bind_receipt(plan, root)?;
        let api = Api::new(owned, database, vec![], None)?;
        Ok(Self {
            host: ControlledUpdate { api, bound, source },
            history,
        })
    }

    pub async fn refresh(&self) -> Result<Report> {
        let report = self.host.api.refresh().await?;
        self.check_target()?;
        Ok(report)
    }

    fn check_target(&self) -> Result<()> {
        if self.host.api.target.observed()? != self.history.target_digest {
            return Err(Error::Protection);
        }
        Ok(())
    }

    /// 仅供独立安装宿主在发布前核对原安装、审计列和函数原文。
    /// 执行宿主不能持有所有者身份，历史连续与当前核对资格仍须独立批准。
    pub async fn check_installation(&self, owner: &Database, expected: &str) -> Result<()> {
        verify_installation(
            &self.host.api,
            self.host.bound.op,
            &self.history,
            owner,
            expected,
            false,
        )
        .await
    }

    pub async fn execute(
        &self,
        request: A::Request,
        key: Uuid,
        body: &str,
        trace: &mut Trace,
    ) -> Result<()> {
        let submission = Submission {
            key,
            history: &self.history,
            recovery: A::recovery,
            ballot: None,
        };
        self.host
            .execute_inner(request, body, trace, Some(submission))
            .await
    }

    /// 单独授权查原键，不能以处理者身份或旧授权替代本次证明。不接收请求原文。
    pub async fn lookup(
        &self,
        request: A::Request,
        key: Uuid,
        trace: &mut Trace,
    ) -> Result<Status> {
        self.lookup_for(request, key, trace, None, None).await
    }

    async fn lookup_for(
        &self,
        request: A::Request,
        key: Uuid,
        trace: &mut Trace,
        archive: Option<Root>,
        vote: Option<workflow::Inspection<'_, A>>,
    ) -> Result<Status> {
        self.host.check_trace(trace)?;
        let _permit = trace.lookup(key)?;
        tokio::time::timeout(
            Duration::from_secs(8),
            self.lookup_once(request, key, trace, archive, vote),
        )
        .await
        .map_err(|_| Error::Busy)?
    }

    async fn lookup_once(
        &self,
        request: A::Request,
        key: Uuid,
        trace: &mut Trace,
        archive: Option<Root>,
        vote: Option<workflow::Inspection<'_, A>>,
    ) -> Result<Status> {
        let host = &self.host;
        let bound = &host.bound;

        let source = host.source.current(None).await?;
        let generation = source.0;
        let proof = source.1.verify(request).ok_or(Error::Forbidden)?;
        let original = locate(proof.context, key)?;
        let expected = vote
            .as_ref()
            .map(|v| v.check(&source.1, &proof))
            .transpose()?;
        self.verify(&source.1, &proof, archive, expected.as_ref())?;
        drop(source);
        let admission = host.api.authorize(bound.op, trace).await?;
        self.check_target()?;
        let mut conn = admission.acquire(&host.api.pool, trace).await?;
        let row = lookup_row(
            conn.client(),
            &self.history,
            if vote.is_some() {
                "lookupVote"
            } else {
                "lookup"
            },
            &original,
            bound.build_id,
            vote.as_ref().map_or(&Value::Null, |v| &v.review.expected),
        )
        .await?;
        conn.release();
        admission.check(trace)?;
        let source = host.source.current(Some(generation)).await?;
        let expected = vote
            .as_ref()
            .map(|v| {
                let scope = v.check(&source.1, &proof)?;
                v.match_original(&row, &scope)?;
                Ok::<_, Error>(scope)
            })
            .transpose()?;
        let result = if row == "unknown" {
            self.verify(&source.1, &proof, archive, expected.as_ref())?;
            Status::Unknown
        } else {
            self.verify(&source.1, &proof, archive, Some(&row["scope"]))?;
            match row["state"].as_str() {
                Some("accepted") => Status::Accepted,
                Some("started") => Status::Started,
                Some("committed") => Status::Committed,
                Some("terminated") => Status::Terminated,
                _ => return Err(Error::Protection),
            }
        };
        // 等待当前授权及核对原资源期间，保护连接和准入期限仍可能失效。
        admission.check(trace)?;
        trace.outcome = Outcome::Read;
        trace.receipt_status = Some(result);
        Ok(result)
    }

    fn verify(
        &self,
        a: &A,
        proof: &Verified,
        archive: Option<Root>,
        stored: Option<&Value>,
    ) -> Result<()> {
        let bound = &self.host.bound;
        bound.check_proof(proof)?;
        if a.recovery(proof.context).as_ref() != Some(&self.history) {
            return Err(Error::Forbidden);
        }
        let expected = if let Some(original) = &archive {
            if a.archived_recovery(proof.context, *original).as_ref() != Some(&self.history) {
                return Err(Error::Forbidden);
            }
            std::str::from_utf8(&original.build_id).map_err(|_| Error::Plan)?
        } else {
            bound.build_id
        };
        let snapshot = a
            .current(bound.root, proof.context.principal)
            .ok_or(Error::Forbidden)?;
        bound.check_resources(proof, &snapshot, stored, expected)
    }
}

impl BoundUpdate<'_, ()> {
    fn check_resources(
        &self,
        proof: &Verified,
        snapshot: &super::Snapshot,
        stored: Option<&Value>,
        expected_build: &str,
    ) -> Result<()> {
        let Principal::Login { appointment, .. } = proof.context.principal else {
            return Err(Error::Forbidden);
        };
        let paths = self.eligible(proof, snapshot)?;
        let Some(stored) = stored else { return Ok(()) };
        if stored.get("appointment").is_none() {
            return Err(Error::Protection);
        }
        let scope: Resources =
            serde_json::from_value(stored.clone()).map_err(|_| Error::Protection)?;
        if scope.appointment != appointment.map(|v| v.to_string())
            || scope.build != expected_build
            || scope.normalization != super::intent::NORMALIZATION
            || scope.model != self.update.model.id
            || !(self.command.min_items as usize..=self.command.max_items as usize)
                .contains(&scope.rows.len())
        {
            return Err(Error::Forbidden);
        }
        let mut expiry = proof.expires_at.min(snapshot.current.expires_at);
        let mut seen = HashSet::new();
        for (key, columns) in scope.rows {
            let id = crate::api::input::key(&key).map_err(|_| Error::Protection)?;
            if !seen.insert(id) || columns.is_empty() || columns.len() > self.update.columns.len() {
                return Err(Error::Protection);
            }
            let mut fields = self.update.columns.iter();
            let actual = columns
                .iter()
                .map(|column| fields.find(|f| f.id == *column).ok_or(Error::Protection))
                .collect::<Result<Vec<_>>>()?;
            let end = paths
                .values()
                .filter(|(path, keys)| {
                    keys.contains(&id)
                        && actual
                            .iter()
                            .all(|f| allow(&path.grant.write, self.update.model, f).is_ok())
                })
                .map(|(path, _)| path.expires_at)
                .max()
                .ok_or(Error::Forbidden)?;
            expiry = expiry.min(end);
        }
        if SystemTime::now() >= expiry {
            return Err(Error::Forbidden);
        }
        Ok(())
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Resources {
    appointment: Option<String>,
    build: String,
    normalization: i16,
    model: String,
    rows: Vec<(String, Vec<String>)>,
}

pub(super) struct Submission<'a, A> {
    key: Uuid,
    history: &'a History,
    recovery: fn(&A, Context) -> Option<History>,
    pub(super) ballot: Option<workflow::Ballot<'a, A>>,
}

impl<A> Submission<'_, A> {
    pub(super) fn check(&self, a: &A, context: Context) -> Result<()> {
        if (self.recovery)(a, context).as_ref() != Some(self.history) {
            return Err(Error::Forbidden);
        }
        if let Some(vote) = &self.ballot {
            vote.check(a, context)?;
        }
        Ok(())
    }
    pub(super) fn prepare(
        &self,
        bound: &BoundUpdate<'_, ()>,
        proof: &Verified,
        groups: &super::Groups,
        targets: &[Target],
    ) -> Result<Attempt> {
        let Intent {
            scope,
            subject,
            operation,
            key,
            appointment,
            build_id,
            normalization,
            digest,
        } = bound.intent(proof, self.key, groups)?;
        let original = vec![
            scope.environment,
            scope.application,
            scope.domain,
            subject,
            operation,
            key,
        ];
        let rows = targets
            .iter()
            .map(|target| {
                (
                    target.key.to_string(),
                    target
                        .mask
                        .iter()
                        .map(|&i| &bound.update.columns[i].id)
                        .collect::<Vec<_>>(),
                )
            })
            .collect::<Vec<_>>();
        let mut binding = json!({"build":build_id,"normalization":normalization,"digest":digest,"model":bound.update.model.id,"rows":rows});
        if let Some(vote) = &self.ballot {
            vote.attach(&mut binding, targets)?;
        }
        binding["appointment"] = json!(appointment.map(|id| id.to_string()));
        Ok(Attempt {
            epoch: self.history.epoch,
            build_id,
            original,
            holder: Uuid::new_v4(),
            attempt: Uuid::new_v4(),
            binding,
        })
    }
    pub(super) fn check_target(&self, api: &Api) -> Result<()> {
        if api.target.observed()? != self.history.target_digest {
            return Err(Error::Protection);
        }
        Ok(())
    }
}

pub(super) struct Attempt {
    build_id: String,
    epoch: Uuid,
    original: Vec<Uuid>,
    holder: Uuid,
    attempt: Uuid,
    binding: Value,
}

impl Attempt {
    // 受理、开始和终止各自提交。未经确认不得进入下一阶段。
    async fn persist(
        &self,
        client: &mut Client,
        action: &str,
        attempt: Option<Uuid>,
        body: &Value,
    ) -> Result<Value> {
        let tx = client
            .transaction()
            .await
            .map_err(|_| Error::CommitUnknown)?;
        let result = tx
            .query_one(
                CALL,
                &[
                    &self.epoch,
                    &action,
                    &self.original,
                    &self.holder,
                    &attempt,
                    body,
                    &self.build_id,
                ],
            )
            .await
            .map_err(|_| Error::CommitUnknown)?
            .try_get(0)
            .map_err(|_| Error::CommitUnknown)?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        Ok(result)
    }
    pub(super) fn hot_binding(&self) -> (&[Uuid], &Value) {
        (&self.original, &self.binding)
    }

    pub(super) async fn accept(&self, client: &mut Client) -> Result<()> {
        if self.accept_once(client).await? {
            Ok(())
        } else {
            Err(Error::CommitUnknown)
        }
    }
    pub(super) async fn accept_once(&self, client: &mut Client) -> Result<bool> {
        let action = if self.binding.get("decision").is_some() {
            "acceptVote"
        } else if self.binding["kind"] == "create" {
            "acceptCreate"
        } else {
            "acceptAudit"
        };
        match self
            .persist(client, action, None, &self.binding)
            .await?
            .as_str()
        {
            Some("accepted") => Ok(true),
            Some("conflict") => Err(Error::Conflict),
            Some("duplicate") => Ok(false),
            _ => Err(Error::Protection),
        }
    }
    pub(super) async fn start(&self, client: &mut Client) -> Result<()> {
        if self
            .persist(client, "start", Some(self.attempt), &Value::Null)
            .await?
            != "ok"
        {
            return Err(Error::CommitUnknown);
        }
        Ok(())
    }
    async fn finish(&self, tx: &Transaction<'_>, action: &str, body: &Value) -> Result<()> {
        let result: Value = tx
            .query_one(
                CALL,
                &[
                    &self.epoch,
                    &action,
                    &self.original,
                    &self.holder,
                    &self.attempt,
                    body,
                    &self.build_id,
                ],
            )
            .await?
            .try_get(0)?;
        if result != "ok" {
            return Err(Error::Protection);
        }
        Ok(())
    }
    pub(super) async fn terminate(
        &self,
        client: &mut Client,
        started: bool,
        error: &Error,
    ) -> Result<()> {
        let reason = match error {
            Error::Conflict => "conflict",
            Error::Forbidden => "rejected",
            _ => "failed",
        };
        if self
            .persist(
                client,
                "stop",
                started.then_some(self.attempt),
                &json!({"reason":reason}),
            )
            .await?
            != "ok"
        {
            return Err(Error::CommitUnknown);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        Snapshot, Update,
        tests::{context, fixture, path, verified},
    };
    use super::*;

    #[test]
    fn only_an_observed_lookup_has_a_status() {
        let mut trace = Trace::start("test", "op");
        let serialized = |t: &Trace| serde_json::to_value(t).unwrap();
        assert!(serialized(&trace).get("receiptLookup").is_none());
        trace.receipt_lookup = true;
        assert_eq!(serialized(&trace)["receiptLookup"], true);
        assert!(serialized(&trace).get("receiptStatus").is_none());
        trace.outcome = Outcome::Read;
        trace.receipt_status = Some(Status::Unknown);
        let read = serialized(&trace);
        assert_eq!(read["receiptStatus"], "unknown");
        assert_eq!(read["outcome"], "read");
        assert_eq!(read["sqlCount"], 0);
    }

    #[test]
    fn same_key_does_not_follow_a_session_or_appointment_change() {
        let ctx = context();
        let key = Uuid::new_v4();
        let mut refreshed = ctx;
        if let Principal::Login {
            session_generation,
            appointment,
            ..
        } = &mut refreshed.principal
        {
            *session_generation = Uuid::new_v4();
            *appointment = Some(Uuid::new_v4());
        }
        assert_eq!(locate(ctx, key).unwrap(), locate(refreshed, key).unwrap());
        refreshed.principal = Principal::Anonymous;
        assert_eq!(locate(refreshed, key), Err(Error::Forbidden));
        assert_eq!(locate(ctx, Uuid::nil()), Err(Error::Input));
    }

    #[test]
    fn lookup_checks_current_whole_paths_for_the_original_rows() {
        let ctx = context();
        let (table, op) = fixture(ctx, None);
        let nowui_ir::Action::Command(command) = &op.action else {
            unreachable!()
        };
        let bound = BoundUpdate {
            authority: (),
            root: ctx.root,
            op: &op,
            command,
            update: Update::new(&table, command).unwrap(),
            max_bytes: 1024,
            build_id: "test",
        };
        let key = Uuid::new_v4();
        let Principal::Login {
            appointment: Some(appointment),
            ..
        } = ctx.principal
        else {
            unreachable!()
        };
        let stored = json!({"appointment":appointment.to_string(),"build":"test","normalization":1,"model":"t","rows":[[key.to_string(),["a","b"]]]});
        let check = |paths, body: &Value| {
            bound.check_resources(
                &verified(ctx),
                &Snapshot {
                    current: verified(ctx),
                    paths,
                },
                Some(body),
                bound.build_id,
            )
        };
        let full = || vec![path(ctx, key, &["T.a", "T.b"])];
        check(full(), &stored).unwrap();
        assert_eq!(
            check(
                vec![path(ctx, key, &["T.a"]), path(ctx, key, &["T.b"])],
                &stored
            ),
            Err(Error::Forbidden)
        );
        assert_eq!(
            check(vec![path(ctx, Uuid::new_v4(), &["T.a", "T.b"])], &stored),
            Err(Error::Forbidden)
        );
        for (field, value) in [
            ("appointment", Value::Null),
            ("build", json!("other")),
            ("model", json!("other")),
            ("normalization", json!(2)),
        ] {
            let mut changed = stored.clone();
            changed[field] = value;
            assert!(check(full(), &changed).is_err());
        }
        for fields in [
            json!([]),
            json!(["a", "a"]),
            json!(["b", "a"]),
            json!(["id"]),
        ] {
            let mut invalid = stored.clone();
            invalid["rows"][0][1] = fields;
            assert!(check(full(), &invalid).is_err());
        }
    }
}
