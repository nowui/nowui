//! 创建的原意图不含生成键。仅获受理的持有者分配一次，核对入口只读已提交结果。
use super::super::{LocalSource, Principal, Root, Verified};
use super::{Attempt, History, ReceiptAuthority, Status, locate, lookup_row};
use crate::{
    Rejection,
    api::{
        Api, Database, Error, Outcome, Report, Result, Trace,
        create::{self, Uses},
        input, model, output,
        write::Work,
    },
};
use nowui_ir::{Action, ApiPlan, Create, Operation};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    time::{Duration, SystemTime},
};
use uuid::Uuid;

pub struct ReceiptCreate<'a, A> {
    api: Api,
    op: &'a Operation,
    spec: &'a Create,
    root: Root,
    source: &'a LocalSource<A>,
    history: History,
}

/// 仅持有已复核的有向构建对。不向查询方提供创建、补发或切换原构建的入口。
pub struct ArchivedCreation<'a, A> {
    current: ReceiptCreate<'a, A>,
    original: Root,
}

impl<A: ReceiptAuthority> ArchivedCreation<'_, A> {
    pub async fn refresh(&self) -> Result<Report> {
        self.current.refresh().await
    }

    pub async fn lookup(
        &self,
        request: A::Request,
        key: Uuid,
        trace: &mut Trace,
    ) -> Result<(Status, Option<Vec<u8>>)> {
        self.current
            .lookup_for(request, key, trace, Some(self.original))
            .await
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    appointment: Option<String>,
    build: String,
    normalization: i16,
    kind: String,
    uses: Uses,
}

impl<'a, A: ReceiptAuthority> ReceiptCreate<'a, A> {
    pub fn bind(
        plan: &'a mut ApiPlan,
        root: Root,
        source: &'a LocalSource<A>,
        database: Database,
        history: History,
    ) -> Result<Self> {
        plan.verify_build_id().map_err(|_| Error::Plan)?;
        if [
            root.scope.environment,
            root.scope.domain,
            root.scope.application,
            root.operation,
        ]
        .iter()
        .any(Uuid::is_nil)
            || root.build_id != plan.build_id.as_bytes()
            || root.scope.application.to_string() != plan.assembly.application.id
        {
            return Err(Error::Plan);
        }
        if history.epoch.is_nil() || history.target_digest.len() != 64 {
            return Err(Error::Protection);
        }
        let op = plan
            .operations
            .iter()
            .find(|op| op.id == root.operation.to_string())
            .ok_or(Error::Plan)?;
        let Action::Create(spec) = &op.action else {
            return Err(Error::Plan);
        };
        let api = Api::new(plan.clone(), database, vec![], None)?;
        Ok(Self {
            api,
            op,
            spec,
            root,
            source,
            history,
        })
    }

    pub async fn refresh(&self) -> Result<Report> {
        let report = self.api.refresh().await?;
        self.target()?;
        Ok(report)
    }

    /// 仅供独立安装宿主在发布前调用。核实原安装及当前创建结果的存储能力，
    /// 返回计划中父键的永久身份。受理历史的连续性和本次读回资格仍须单独核实。
    pub async fn check_installation(&self, owner: &Database, expected: &str) -> Result<&str> {
        if expected.len() != 64
            || !expected
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(Error::Protection);
        }
        let mut trace = Trace::start(&self.api.plan.build_id, &self.op.id);
        let admission = self.api.authorize(self.op, &mut trace).await?;
        self.target()?;
        let mut client = owner.owner(&self.api.target).await?;
        let tx = client.build_transaction().read_only(true).start().await?;
        self.api
            .target
            .verify_owner_target(tx.client(), owner.user(), false)
            .await?;
        tx.batch_execute("LOCK TABLE __nowui_build, __nowui_receipt_origin, __nowui_receipts IN ACCESS SHARE MODE").await?;
        if self.api.receipt_installation(&tx).await? != expected {
            return Err(Error::Protection);
        }

        self.api
            .check_creation_storage(&tx, self.history.epoch)
            .await?;
        let current: bool = tx.query_one(
            "SELECT (SELECT count(*)=1 AND bool_and(build_id=$1 AND target=$2) FROM ONLY __nowui_build)
             AND (SELECT count(*)=1 AND bool_and(epoch=$3 AND relation='__nowui_receipts'::regclass
                    AND storage=pg_relation_filenode(relation)) FROM ONLY __nowui_receipt_origin)",
            &[&self.api.plan.build_id, &self.history.target_digest, &self.history.epoch],
        ).await?.try_get(0)?;
        tx.commit().await?;
        if !current {
            return Err(Error::Protection);
        }
        admission.confirm(&mut trace).await?;
        let parent = model(&self.api.plan, &self.spec.parent.model)?;
        Ok(&crate::api::primary_key(parent)?.id)
    }

    /// 仅由受信安装宿主调用。两版完整计划、安装标识及父键均取自各自的批准原件。
    pub async fn into_archive(
        self,
        archive: &mut ApiPlan,
        original: Root,
        owner: &Database,
        installation_id: &str,
        parent_key_id: &str,
    ) -> Result<ArchivedCreation<'a, A>> {
        if original.scope != self.root.scope
            || original.operation != self.root.operation
            || original.build_id != archive.build_id.as_bytes()
        {
            return Err(Error::Plan);
        }
        archive.verify_build_id().map_err(|_| Error::Plan)?;
        crate::api::setup::validate(archive, None)?;
        archive
            .check_create_archive(
                &self.api.plan,
                &original.scope.application.to_string(),
                &self.op.id,
            )
            .map_err(|_| Error::Plan)?;
        if self.check_installation(owner, installation_id).await? != parent_key_id {
            return Err(Error::Protection);
        }
        Ok(ArchivedCreation {
            current: self,
            original,
        })
    }

    fn target(&self) -> Result<()> {
        if self.api.target.observed()? != self.history.target_digest {
            return Err(Error::Protection);
        }
        Ok(())
    }

    fn check_trace(&self, t: &Trace) -> Result<()> {
        if t.build_id != self.api.plan.build_id
            || t.operation_id != self.op.id
            || t.outcome != Outcome::Rejected
            || t.receipt_lookup
            || !t.statements.is_empty()
        {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    // 创建由一条完整授权覆盖父子及实际列。独立核对还须同路径覆盖每个已生成父键。
    fn authorize(
        &self,
        a: &A,
        proof: &Verified,
        uses: Option<&Uses>,
        keys: &[Uuid],
        required: Option<Uuid>,
    ) -> Result<Uuid> {
        let ctx = proof.context;
        if ctx.root != self.root
            || !ctx.valid(None)
            || proof.expires_at <= SystemTime::now()
            || a.recovery(ctx).as_ref() != Some(&self.history)
        {
            return Err(Error::Forbidden);
        }
        let snapshot = a
            .current(self.root, ctx.principal)
            .ok_or(Error::Forbidden)?;
        let now = SystemTime::now();
        if snapshot.current.context != ctx
            || snapshot.current.expires_at.min(proof.expires_at) <= now
        {
            return Err(Error::Forbidden);
        }
        let parent = model(&self.api.plan, &self.spec.parent.model)?;
        let mut seen = HashSet::new();
        let mut selected = None;
        for p in snapshot.paths {
            if p.id.is_nil() || !seen.insert(p.id) {
                return Err(Error::Forbidden);
            }
            let g = &p.grant;
            if p.context != ctx
                || !p.operation_allowed
                || p.expires_at <= now
                || g.operation_id != self.op.id
                || required.is_some_and(|id| id != p.id)
            {
                continue;
            }
            match create::authorize(&self.api.plan, self.spec, g, uses) {
                Ok(()) => (),
                Err(Error::Forbidden) => continue,
                Err(e) => return Err(e),
            }
            if !keys.is_empty()
                && !g
                    .keys(parent)
                    .is_ok_and(|allowed| keys.iter().all(|key| allowed.contains(key)))
            {
                continue;
            }
            selected.get_or_insert((p.id, p.expires_at));
        }
        let (id, expiry) = selected.ok_or(Error::Forbidden)?;
        if expiry
            .min(proof.expires_at)
            .min(snapshot.current.expires_at)
            <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        Ok(id)
    }

    pub async fn execute(
        &self,
        request: A::Request,
        key: Uuid,
        body: &str,
        trace: &mut Trace,
    ) -> Result<Vec<u8>> {
        self.check_trace(trace)?;
        let work = self.api.budget.run(std::slice::from_ref(&body), |_| {
            self.execute_once(request, key, body, trace)
        });
        match tokio::time::timeout(Duration::from_secs(8), work).await {
            _ if trace.outcome == Outcome::Unknown => Err(Error::CommitUnknown),
            Ok(Ok(r)) => r,
            Ok(Err(Rejection::TooManyItems | Rejection::TooManyBytes)) => Err(Error::Limit),
            _ => Err(Error::Busy),
        }
    }

    async fn execute_once(
        &self,
        request: A::Request,
        key: Uuid,
        body: &str,
        trace: &mut Trace,
    ) -> Result<Vec<u8>> {
        let source = self.source.current(None).await?;
        let generation = source.0;
        let proof = source.1.verify(request).ok_or(Error::Forbidden)?;
        let original = locate(proof.context, key)?;
        let Principal::Login { appointment, .. } = proof.context.principal else {
            return Err(Error::Forbidden);
        };
        let request = input::split(&self.op.action, body, trace)?;
        let plan = &self.api.plan;
        let draft = create::draft(plan, self.spec, &request.rows, trace)?;
        let uses = draft.uses();
        let path = self.authorize(&source.1, &proof, Some(&uses), &[], None)?;
        drop(source);
        let digest = draft.digest(&plan.build_id, &self.op.id)?;
        let attempt = Attempt {
            build_id: plan.build_id.clone(),
            epoch: self.history.epoch,
            original,
            holder: Uuid::new_v4(),
            attempt: Uuid::new_v4(),
            binding: json!({"kind":"create","appointment":appointment.map(|id|id.to_string()),"normalization":1,"build":plan.build_id,"digest":digest,"uses":uses}),
        };
        let recheck = |a: &A| self.authorize(a, &proof, Some(&uses), &[], Some(path));
        let admission = self.api.authorize(self.op, trace).await?;
        self.target()?;
        let mut conn = admission.acquire(&self.api.pool, trace).await?;
        let batch = {
            let source = self.source.current(Some(generation)).await?;
            recheck(&source.1)?;
            admission.check(trace)?;
            trace.outcome = Outcome::Unknown;
            if let Err(error) = attempt.accept(conn.client()).await {
                if error == Error::Conflict {
                    trace.outcome = Outcome::Rejected;
                }
                return Err(error);
            }
            let prepared = admission
                .check(trace)
                .and_then(|_| recheck(&source.1))
                .and_then(|_| draft.allocate());
            let batch = match prepared {
                Ok(batch) => batch,
                Err(error) => {
                    attempt.terminate(conn.client(), false, &error).await?;
                    conn.release();
                    trace.outcome = Outcome::Rejected;
                    return Err(error);
                }
            };
            attempt.start(conn.client()).await?;
            batch
        };
        let tx = conn.client().transaction().await?;
        let applied = async {
            let Work::Groups {
                currency: None,
                groups,
            } = batch.work
            else {
                return Err(Error::Plan);
            };
            trace.group_count = Some(groups.len());
            let mut pending = batch.result.ok_or(Error::Plan)?;
            for group in groups {
                admission.check(trace)?;
                group.apply(&tx, trace, Some(&mut pending)).await?;
            }
            let (response, keys) = pending.created(trace)?;
            attempt.finish(&tx, "commitCreate", &keys).await?;
            let count = uses.len();
            admission.confirm(trace).await?;
            let guard = self.source.current(Some(generation)).await?;
            recheck(&guard.1)?;
            admission.check(trace)?;
            Ok((guard, response, count))
        }
        .await;
        let (guard, response, count) = match applied {
            Ok(r) => r,
            Err(error) => {
                tx.rollback().await?;
                attempt.terminate(conn.client(), true, &error).await?;
                conn.release();
                trace.outcome = Outcome::RolledBack;
                return Err(error);
            }
        };
        self.source.commit(tx).await?;
        conn.release();
        trace.outcome = Outcome::Committed;
        recheck(&guard.1)?;
        admission.check(trace)?;
        trace.result_count = Some(count);
        Ok(response)
    }

    /// 仅按原键核对。不接收业务正文，未提交没有结果，缺一项资格就不交付。
    pub async fn lookup(
        &self,
        request: A::Request,
        key: Uuid,
        trace: &mut Trace,
    ) -> Result<(Status, Option<Vec<u8>>)> {
        self.lookup_for(request, key, trace, None).await
    }

    async fn lookup_for(
        &self,
        request: A::Request,
        key: Uuid,
        trace: &mut Trace,
        archive: Option<Root>,
    ) -> Result<(Status, Option<Vec<u8>>)> {
        self.check_trace(trace)?;
        trace.receipt_lookup = true;
        let _permit = crate::api::capacity::admit(
            &crate::api::capacity::process().recovery,
            key.as_bytes().len(),
        )?;
        tokio::time::timeout(Duration::from_secs(8), async {
            let source = self.source.current(None).await?;
            let generation = source.0;
            let proof = source.1.verify(request).ok_or(Error::Forbidden)?;
            let original = locate(proof.context, key)?;
            self.authorize(&source.1, &proof, None, &[], None)?;
            let check_archive = |authority: &A| {
                if let Some(old) = archive
                    && authority.archived_recovery(proof.context, old).as_ref()
                        != Some(&self.history)
                {
                    return Err(Error::Forbidden);
                }
                Ok(())
            };
            check_archive(&source.1)?;
            drop(source);
            let admission = self.api.authorize(self.op, trace).await?;
            self.target()?;
            let mut conn = admission.acquire(&self.api.pool, trace).await?;
            let row = lookup_row(
                conn.client(),
                &self.history,
                "lookupCreate",
                &original,
                &self.api.plan.build_id,
            )
            .await?;
            conn.release();
            let source = self.source.current(Some(generation)).await?;
            let expected = archive.unwrap_or(self.root);
            let result = self.recover(&source.1, &proof, row, expected)?;
            check_archive(&source.1)?;
            admission.check(trace)?;
            trace.outcome = Outcome::Read;
            trace.receipt_status = Some(result.0);
            Ok(result)
        })
        .await
        .map_err(|_| Error::Busy)?
    }

    fn recover(
        &self,
        a: &A,
        proof: &Verified,
        row: Value,
        expected: Root,
    ) -> Result<(Status, Option<Vec<u8>>)> {
        if row == "unknown" {
            self.authorize(a, proof, None, &[], None)?;
            return Ok((Status::Unknown, None));
        }
        let Principal::Login { appointment, .. } = proof.context.principal else {
            return Err(Error::Forbidden);
        };
        let scope = &row["scope"];
        if scope.get("appointment").is_none() {
            return Err(Error::Protection);
        }
        let stored: Stored =
            serde_json::from_value(scope.clone()).map_err(|_| Error::Protection)?;
        if stored.kind != "create"
            || stored.build.as_bytes() != expected.build_id
            || stored.normalization != 1
            || stored.appointment != appointment.map(|id| id.to_string())
        {
            return Err(Error::Forbidden);
        }
        let status = match row["state"].as_str() {
            Some("committed") => Status::Committed,
            Some("accepted") => Status::Accepted,
            Some("started") => Status::Started,
            Some("terminated") => Status::Terminated,
            _ => return Err(Error::Protection),
        };
        if status != Status::Committed {
            if row.get("keys") != Some(&Value::Null) {
                return Err(Error::Protection);
            }
            self.authorize(a, proof, Some(&stored.uses), &[], None)?;
            return Ok((status, None));
        }
        let ids = parent_keys(&row["keys"], stored.uses.len(), self.spec.result.max_items)?;
        self.authorize(a, proof, Some(&stored.uses), &ids, None)?;
        let list = ids
            .into_iter()
            .map(|id| json!({(&self.spec.parent.key):id.to_string()}))
            .collect::<Vec<_>>();
        Ok((
            status,
            Some(output::encode(&json!({(&self.spec.result.name):list}))?),
        ))
    }
}

fn parent_keys(value: &Value, count: usize, max: u32) -> Result<Vec<Uuid>> {
    let keys = value.as_array().ok_or(Error::Protection)?;
    if keys.is_empty() || keys.len() != count || keys.len() > max as usize {
        return Err(Error::Protection);
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::new();

    for (i, pair) in keys.iter().enumerate() {
        let [index, key] = pair
            .as_array()
            .map(Vec::as_slice)
            .ok_or(Error::Protection)?
        else {
            return Err(Error::Protection);
        };
        if index.as_u64() != Some(i as u64) {
            return Err(Error::Protection);
        }
        let text = key.as_str().ok_or(Error::Protection)?;
        if !nowui_ir::uuid_v4(text) {
            return Err(Error::Protection);
        }
        let id = input::key(text).map_err(|_| Error::Protection)?;
        if !seen.insert(id) {
            return Err(Error::Protection);
        }
        ids.push(id);
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retained_result_requires_a_distinct_key_at_each_original_index() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let (x, y) = (a.to_string(), b.to_string());
        let pairs = json!([[0, x], [1, y]]);
        assert_eq!(parent_keys(&pairs, 2, 2).unwrap(), [a, b]);
        assert!(parent_keys(&pairs, 2, 1).is_err());
        assert!(parent_keys(&pairs, 1, 2).is_err());
        for bad in [
            json!([[1, y], [0, x]]),
            json!([[0, x], [1, x]]),
            json!([[0, x], [0, y]]),
            json!([[0, x], [1, null]]),
            json!([[0, x], [1, y, 2]]),
            json!([[0, x], [1, ""]]),
        ] {
            assert!(parent_keys(&bad, 2, 2).is_err());
        }
    }
}
