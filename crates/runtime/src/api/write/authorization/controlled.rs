//! 仅限单一进程内的权威来源。所有撤权、任职及资源变化都必须经同一来源排序。
//! 不能用远端缓存、可独立变更的来源或同一授权的多个副本作为提交保护。
pub mod fields;
mod hot;
use super::receipt::{Attempt, Submission};
use super::{Authority, BoundUpdate, Error, Groups, Result, Root, Trace, Update, Verified, allow};
use crate::api::{
    Api, Database, Outcome, Report,
    db::{Bindings, BoundSql},
    trace::Statement,
};
use nowui_ir::{ApiPlan, quote_identifier as quote};
use std::{
    collections::HashMap,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime},
};
use tokio::sync::{RwLock, RwLockReadGuard};
use tokio_postgres::{Transaction, types::Type};
use uuid::Uuid;

/// 按实际授权范围共享。并发写入可共享最终检查，撤权须独占。
/// 同域同库的受控直接更新必须共用唯一实例，不能按操作或构建拆分。
/// 多进程或外部写者需要另有统一准入，本地占位无法覆盖。
pub struct LocalSource<A> {
    hot: hot::Gate,
    state: RwLock<Option<(Uuid, A)>>,
    uncertain: AtomicBool,
}

impl<A> LocalSource<A> {
    pub fn new(authority: A) -> Self {
        Self {
            hot: hot::Gate::default(),
            state: RwLock::new(Some((Uuid::new_v4(), authority))),
            uncertain: AtomicBool::new(false),
        }
    }

    pub(super) async fn current(
        &self,
        expected: Option<Uuid>,
    ) -> Result<RwLockReadGuard<'_, (Uuid, A)>> {
        let guard = self.state.read().await;
        if self.uncertain.load(Ordering::Acquire) {
            return Err(Error::Protection);
        }
        let active =
            RwLockReadGuard::try_map(guard, Option::as_ref).map_err(|_| Error::Forbidden)?;
        if expected.is_some_and(|generation| generation != active.0) {
            return Err(Error::Forbidden);
        }
        Ok(active)
    }

    /// 换代、改派和重授都须使用新修订。回调失败或中断时不恢复旧资格。
    pub async fn change(&self, change: impl FnOnce(A) -> Option<A>) -> Result<()> {
        let mut state = self.state.write().await;
        if self.uncertain.load(Ordering::Acquire) {
            return Err(Error::CommitUnknown);
        }
        let (_, previous) = state.take().ok_or(Error::Forbidden)?;
        // 即使宿主交回相同名称与内容，已进入排队的请求也不能跨换代继续。
        *state = change(previous).map(|next| (Uuid::new_v4(), next));
        Ok(())
    }

    pub(super) async fn commit(&self, tx: deadpool_postgres::Transaction<'_>) -> Result<()> {
        Commit {
            uncertain: &self.uncertain,
            confirmed: false,
        }
        .confirm(tx.commit())
        .await
    }

    pub async fn revoke(&self) -> Result<()> {
        self.change(|_| None).await
    }
}

// 从发出 COMMIT 到收到确认之间取消或断线，不能让撤权方误认旧写已经结束。
struct Commit<'a> {
    uncertain: &'a AtomicBool,
    confirmed: bool,
}
impl Commit<'_> {
    async fn confirm<E>(
        mut self,
        response: impl Future<Output = std::result::Result<(), E>>,
    ) -> Result<()> {
        response.await.map_err(|_| Error::CommitUnknown)?;
        self.confirmed = true;
        Ok(())
    }
}

impl Drop for Commit<'_> {
    fn drop(&mut self) {
        if !self.confirmed {
            self.uncertain.store(true, Ordering::Release);
        }
    }
}

pub struct ControlledUpdate<'a, A> {
    pub(super) api: Api,
    pub(super) bound: BoundUpdate<'a, ()>,
    pub(super) source: &'a LocalSource<A>,
}

pub(super) struct Target {
    pub(super) index: usize,
    pub(super) key: Uuid,
    pub(super) version: i64,
    pub(super) path: Uuid,
    pub(super) mask: Vec<usize>,
}

impl Update<'_> {
    fn lock_rows(&self, targets: &[Target]) -> BoundSql {
        let mut args = Bindings::default();
        let keys = args.push_array(targets.iter().map(|t| t.key).collect(), Type::UUID_ARRAY);
        let versions = args.push_array(
            targets.iter().map(|t| t.version).collect(),
            Type::INT8_ARRAY,
        );
        let (state, indexes) = self.state_predicate(&mut args);
        let key = quote(&self.key.column);
        let version = quote(&self.version.column);
        let sql = format!(
            "SELECT t.{key} FROM {} AS t JOIN unnest({keys},{versions}) AS s(k,v)
            ON t.{key}=s.k AND t.{version}=s.v{state} ORDER BY t.{key} FOR UPDATE OF t",
            quote(&self.model.table)
        );
        let mut columns = vec![self.key.name.clone(), self.version.name.clone()];
        if let Some((state, _)) = self.precondition {
            columns.push(state.name.clone())
        }
        let mut statement = Statement::write(
            "updateLock",
            columns,
            targets.iter().map(|t| t.index).collect(),
            &args,
        );
        statement.condition_indexes = indexes;
        BoundSql {
            sql,
            args,
            statement,
        }
    }
}

async fn lock(
    tx: &Transaction<'_>,
    query: BoundSql,
    targets: &[Target],
    trace: &mut Trace,
) -> Result<bool> {
    trace.record(query.statement);
    trace.driver_call_count += 1;
    let rows = tx.query_typed(&query.sql, &query.args.params()).await?;
    trace.rows(rows.len());
    let mut expected: HashMap<_, _> = targets.iter().map(|t| (t.key, t.index)).collect();
    let matched = &mut trace
        .statements
        .last_mut()
        .ok_or(Error::Plan)?
        .matched_indexes;
    for row in rows {
        let id: Uuid = row.try_get(0)?;
        matched.push(expected.remove(&id).ok_or(Error::Database)?);
    }
    matched.sort_unstable();
    Ok(expected.is_empty())
}

// 每组 RETURNING 已按原键核过版本和值。这里只接受全部原项恰好命中一次。
fn audit_update(trace: &Trace, revision: Uuid, targets: &[Target]) -> Result<serde_json::Value> {
    let (lock, groups) = trace.statements.split_first().ok_or(Error::Protection)?;
    if targets.is_empty()
        || revision.is_nil()
        || trace.input_count != Some(targets.len())
        || trace.group_count != Some(groups.len())
        || lock.kind != "updateLock"
        || !lock.input_indexes.iter().copied().eq(0..targets.len())
        || lock.input_indexes != lock.matched_indexes
        || lock.row_count != Some(targets.len())
    {
        return Err(Error::Protection);
    }
    let mut paths = vec![Uuid::nil(); targets.len()];
    for group in groups {
        if group.kind != "update"
            || group.input_indexes.is_empty()
            || group.input_indexes != group.matched_indexes
            || group.row_count != Some(group.input_indexes.len())
        {
            return Err(Error::Protection);
        }
        for &index in &group.matched_indexes {
            let target = targets.get(index).ok_or(Error::Protection)?;
            if target.index != index || target.path.is_nil() || !paths[index].is_nil() {
                return Err(Error::Protection);
            }
            paths[index] = target.path;
        }
    }
    if paths.iter().any(Uuid::is_nil) {
        return Err(Error::Protection);
    }
    Ok(serde_json::json!({
        "trace": trace.original_id()?.to_string(), "revision": revision.to_string(),
        "paths": paths.iter().map(Uuid::to_string).collect::<Vec<_>>()
    }))
}

// 受理开始后只有确认拒绝、终止或提交才能覆盖未知状态。
// 包括业务事务启动、回滚应答和事务外终止记录丢失。
fn delivery(outcome: Outcome, result: Result<()>) -> Result<()> {
    if outcome == Outcome::Unknown {
        Err(Error::CommitUnknown)
    } else {
        result
    }
}

impl<'a, A: Authority> ControlledUpdate<'a, A> {
    /// 只用普通入口已能核准的计划。此类型不提供直接访问内部 Api 的途径。
    pub fn bind(
        plan: &'a mut ApiPlan,
        root: Root,
        source: &'a LocalSource<A>,
        database: Database,
    ) -> Result<Self> {
        if plan.has_access_exceptions() {
            return Err(Error::Plan);
        }
        let owned = plan.clone();
        let bound = BoundUpdate::bind(plan, root, ())?;
        let api = Api::new(owned, database, vec![], None)?;
        Ok(ControlledUpdate { api, bound, source })
    }

    pub async fn refresh(&self) -> Result<Report> {
        self.api.refresh().await
    }

    pub async fn execute(&self, request: A::Request, body: &str, trace: &mut Trace) -> Result<()> {
        self.execute_inner(request, body, trace, None).await
    }

    pub(super) fn check_trace(&self, trace: &Trace) -> Result<()> {
        if trace.build_id != self.bound.build_id
            || trace.operation_id != self.bound.op.id
            || trace.receipt_lookup
            || trace.outcome != Outcome::Rejected
            || !trace.statements.is_empty()
        {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    pub(super) async fn execute_inner(
        &self,
        request: A::Request,
        body: &str,
        trace: &mut Trace,
        submission: Option<Submission<'_, A>>,
    ) -> Result<()> {
        self.check_trace(trace)?;
        if self.bound.command.recovery.is_some() != submission.is_some() {
            return Err(Error::Plan);
        }
        let _permit = trace.online(&self.api.budget, body.len())?;
        let work = async {
            let source = self.source.current(None).await?;
            let generation = source.0;
            let proof = source.1.verify(request).ok_or(Error::Forbidden)?;
            self.bound.check_proof(&proof)?;
            if let Some(s) = &submission {
                trace.original_id()?;
                s.check(&source.1, proof.context)?;
            }
            let snapshot = source
                .1
                .current(self.bound.root, proof.context.principal)
                .ok_or(Error::Forbidden)?;
            let (decision, groups) = self.bound.prepare(&proof, &snapshot, body, trace)?;
            drop(source);
            drop(snapshot);
            let mut targets = Vec::with_capacity(decision.paths.len());
            for (mask, changes) in &groups {
                for c in changes {
                    targets.push(Target {
                        index: c.index,
                        key: c.key,
                        version: c.version,
                        path: decision.paths[c.index],
                        mask: mask.clone(),
                    });
                }
            }
            targets.sort_unstable_by_key(|t| t.index);
            let attempt = submission
                .as_ref()
                .map(|s| s.prepare(&self.bound, &proof, &groups, &targets))
                .transpose()?;
            let receipt = submission.zip(attempt);
            self.apply(generation, &proof, &targets, groups, trace, receipt)
                .await
        };
        match tokio::time::timeout(Duration::from_secs(8), work).await {
            Ok(result) => delivery(trace.outcome, result),
            Err(_) if trace.outcome == Outcome::Unknown => Err(Error::CommitUnknown),
            _ => Err(Error::Busy),
        }
    }

    async fn apply(
        &self,
        generation: Uuid,
        proof: &Verified,
        targets: &[Target],
        groups: Groups,
        trace: &mut Trace,
        receipt: Option<(Submission<'_, A>, Attempt)>,
    ) -> Result<()> {
        let binding = if let Some((s, a)) = &receipt {
            s.check_target(&self.api)?;
            Some(a.hot_binding())
        } else {
            None
        };
        let mut permit = self
            .source
            .hot
            .reserve(self.bound.update.model, targets, binding)
            .inspect_err(|e| trace.row_rejected(e))?;
        let admission = self.api.authorize(self.bound.op, trace).await?;
        let query = self.bound.update.lock_rows(targets);
        let writes = self.bound.update.writes(groups)?;
        trace.group_count = Some(writes.len());
        let mut conn = admission.acquire(&self.api.pool, trace).await?;
        if let Some((s, a)) = &receipt {
            s.check_target(&self.api)?;
            let source = self.source.current(Some(generation)).await?;
            s.check(&source.1, proof.context)?;
            self.bound.recheck(&source.1, proof, targets)?;
            trace.outcome = Outcome::Unknown;
            permit.dispatch();
            match a.accept_once(conn.client()).await {
                Ok(true) => (),
                Ok(false) => {
                    permit.confirmed();
                    conn.release();
                    return Err(Error::CommitUnknown);
                }
                Err(Error::Conflict) => {
                    permit.confirmed();
                    conn.release();
                    trace.outcome = Outcome::Rejected;
                    return Err(Error::Conflict);
                }
                Err(e) => return Err(e),
            }
            // 等原键后先复核。此时尚未开始尝试，不能记为业务事务已回滚。
            let checked = admission
                .check(trace)
                .and_then(|_| s.check(&source.1, proof.context))
                .and_then(|_| self.bound.recheck(&source.1, proof, targets));
            if let Err(error) = checked {
                a.terminate(conn.client(), false, &error).await?;
                permit.confirmed();
                conn.release();
                trace.outcome = Outcome::Rejected;
                return Err(error);
            }
            a.start(conn.client()).await?;
        }
        let tx = conn.client().transaction().await?;
        if receipt.is_none() {
            trace.outcome = Outcome::Failed;
        }
        let result = async {
            admission.check(trace)?;
            if receipt.is_none() {
                let source = self.source.current(Some(generation)).await?;
                self.bound.recheck(&source.1, proof, targets)?;
                permit.dispatch();
            }
            let complete = lock(&tx, query, targets, trace).await?;
            if complete
                && let Some((s, a)) = &receipt
                && let Some(vote) = &s.ballot
            {
                admission.check(trace)?;
                vote.lock(&tx, a).await?;
            }
            {
                let source = self.source.current(Some(generation)).await?;
                if let Some((s, _)) = &receipt {
                    s.check(&source.1, proof.context)?;
                }
                self.bound.recheck(&source.1, proof, targets)?;
            }
            if !complete {
                return Err(Error::Conflict);
            }
            for write in writes {
                admission.check(trace)?;
                write.apply(&tx, trace, None).await?;
            }
            if let Some((s, a)) = &receipt {
                let audit = audit_update(trace, proof.context.revision, targets)?;
                s.commit_update(&tx, a, audit).await?;
            }
            admission.confirm(trace).await?;
            let guard = self.source.current(Some(generation)).await?;
            if let Some((s, _)) = &receipt {
                s.check(&guard.1, proof.context)?;
            }
            self.bound.recheck(&guard.1, proof, targets)?;
            admission.check(trace)?;
            Ok(guard)
        }
        .await;
        let guard = match result {
            Ok(guard) => guard,
            Err(error) => {
                if receipt.is_some() {
                    trace.outcome = Outcome::Unknown;
                }
                tx.rollback().await?;
                if let Some((_, a)) = &receipt {
                    a.terminate(conn.client(), true, &error).await?;
                }
                permit.confirmed();
                conn.release();
                trace.outcome = Outcome::RolledBack;
                return Err(error);
            }
        };
        trace.outcome = Outcome::Unknown;
        self.source.commit(tx).await?;
        permit.confirmed();
        drop(guard);
        conn.release();
        trace.result_count = Some(0);
        trace.outcome = Outcome::Committed;
        Ok(())
    }
}

impl BoundUpdate<'_, ()> {
    fn recheck<A: Authority>(
        &self,
        authority: &A,
        proof: &Verified,
        targets: &[Target],
    ) -> Result<()> {
        let snapshot = authority
            .current(self.root, proof.context.principal)
            .ok_or(Error::Forbidden)?;
        self.recheck_paths(proof, targets, &snapshot)
    }

    fn recheck_paths(
        &self,
        proof: &Verified,
        targets: &[Target],
        snapshot: &super::Snapshot,
    ) -> Result<()> {
        let eligible = self.eligible(proof, snapshot)?;
        let mut expiry = proof.expires_at.min(snapshot.current.expires_at);
        for target in targets {
            let (path, keys) = eligible.get(&target.path).ok_or(Error::Forbidden)?;
            if !keys.contains(&target.key) {
                return Err(Error::Forbidden);
            }
            expiry = expiry.min(path.expires_at);
            for &index in &target.mask {
                allow(
                    &path.grant.write,
                    self.update.model,
                    self.update.columns[index],
                )?;
            }
        }
        if SystemTime::now() >= expiry {
            return Err(Error::Forbidden);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        Snapshot,
        tests::{Host, context, fixture, path, verified},
    };
    use super::*;
    use std::{cell::RefCell, time::UNIX_EPOCH};

    fn audited_batch() -> (Trace, Uuid, Vec<Target>) {
        let mut trace = Trace::start("build", "op");
        let targets = (0..3)
            .map(|index| Target {
                index,
                key: Uuid::new_v4(),
                version: 1,
                path: Uuid::new_v4(),
                mask: vec![index % 2],
            })
            .collect();
        trace.input_count = Some(3);
        trace.group_count = Some(2);
        for (kind, indexes) in [
            ("updateLock", vec![0, 1, 2]),
            ("update", vec![1]),
            ("update", vec![0, 2]),
        ] {
            let mut statement =
                Statement::write(kind, vec![], indexes.clone(), &Bindings::default());
            statement.row_count = Some(indexes.len());
            statement.matched_indexes = indexes;
            trace.record(statement);
        }
        (trace, Uuid::new_v4(), targets)
    }

    #[test]
    fn audit_follows_input_order_without_exposing_paths_in_trace() {
        let (mut trace, revision, mut targets) = audited_batch();
        targets[2].path = targets[0].path;
        let audit = audit_update(&trace, revision, &targets).unwrap();
        assert_eq!(
            audit,
            serde_json::json!({
                "trace":trace.trace_id, "revision":revision.to_string(),
                "paths":targets.iter().map(|t|t.path.to_string()).collect::<Vec<_>>()
            })
        );
        let public = serde_json::to_string(&trace).unwrap();
        assert!(!public.contains(&revision.to_string()));
        assert!(
            targets
                .iter()
                .all(|t| !public.contains(&t.path.to_string()))
        );
        trace.trace_id = Uuid::new_v4().to_string();
        assert_eq!(
            audit_update(&trace, revision, &targets),
            Err(Error::Forbidden)
        );
    }

    #[test]
    fn incomplete_or_repeated_matches_never_form_success_evidence() {
        let (trace, revision, mut targets) = audited_batch();
        assert!(audit_update(&trace, Uuid::nil(), &targets).is_err());
        targets.swap(0, 1);
        assert!(audit_update(&trace, revision, &targets).is_err());
        targets.swap(0, 1);
        for indexes in [vec![0], vec![0, 1], vec![0, 0], vec![0, 3]] {
            let (mut trace, _, _) = audited_batch();
            let group = &mut trace.statements[2];
            group.row_count = Some(indexes.len());
            group.input_indexes = indexes.clone();
            group.matched_indexes = indexes;
            assert!(audit_update(&trace, revision, &targets).is_err());
        }
        for index in 0..3 {
            let (mut trace, _, _) = audited_batch();
            trace.statements[index].matched_indexes.pop();
            assert!(audit_update(&trace, revision, &targets).is_err());
        }
    }

    #[test]
    fn unconfirmed_receipt_never_reports_a_definitive_failure() {
        for error in [
            Error::Database,
            Error::Busy,
            Error::Protection,
            Error::Conflict,
            Error::Forbidden,
        ] {
            assert_eq!(
                delivery(Outcome::Unknown, Err(error.clone())),
                Err(Error::CommitUnknown)
            );
            for state in [Outcome::Failed, Outcome::Rejected, Outcome::RolledBack] {
                assert_eq!(delivery(state, Err(error.clone())), Err(error.clone()));
            }
        }
        assert_eq!(delivery(Outcome::Committed, Ok(())), Ok(()));
    }

    #[tokio::test]
    async fn lost_confirmation_after_effect_blocks_source_without_retry() {
        for delivered in [false, true] {
            let source = LocalSource::new(());
            let guard = source.current(None).await.unwrap();
            let pending = Commit {
                uncertain: &source.uncertain,
                confirmed: false,
            };
            let (send, receive) = tokio::sync::oneshot::channel();
            let mut confirmations = std::pin::pin!(pending.confirm(receive));
            std::future::poll_fn(|cx| {
                assert!(confirmations.as_mut().poll(cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            // 模拟驱动端完成，执行器只能看到应答通道的最终结果。
            if delivered {
                send.send(()).unwrap();
            } else {
                drop(send);
            }
            let result = confirmations.await;
            drop(guard);
            if delivered {
                result.unwrap();
                assert!(source.current(None).await.is_ok());
            } else {
                assert_eq!(
                    delivery(Outcome::Unknown, result),
                    Err(Error::CommitUnknown)
                );
                assert!(matches!(source.current(None).await, Err(Error::Protection)));
                assert_eq!(source.revoke().await, Err(Error::CommitUnknown));
            }
        }
    }

    #[tokio::test]
    async fn revoke_and_replace_invalidate_waiting_writes() {
        let source = LocalSource::new(());
        let generation = source.current(None).await.unwrap().0;
        source.change(Some).await.unwrap();
        assert!(matches!(
            source.current(Some(generation)).await,
            Err(Error::Forbidden)
        ));
        source.revoke().await.unwrap();
        assert!(matches!(source.current(None).await, Err(Error::Forbidden)));
    }

    #[tokio::test]
    async fn revoke_waits_for_final_guard_and_unknown_outcome_stops_source() {
        for confirmed in [true, false] {
            let source = LocalSource::new(());
            let guard = source.current(None).await.unwrap();
            let mut revoke = std::pin::pin!(source.revoke());
            std::future::poll_fn(|cx| {
                assert!(revoke.as_mut().poll(cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            drop(Commit {
                uncertain: &source.uncertain,
                confirmed,
            });
            drop(guard);
            if confirmed {
                revoke.await.unwrap();
                assert!(matches!(source.current(None).await, Err(Error::Forbidden)));
            } else {
                assert_eq!(revoke.await, Err(Error::CommitUnknown));
                assert!(matches!(source.current(None).await, Err(Error::Protection)));
            }
        }
    }

    #[test]
    fn lock_and_both_checks_use_the_original_rows_and_paths() {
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
        let id = Uuid::new_v4();
        let targets = [Target {
            key,
            index: 0,
            version: 3,
            mask: vec![0, 1],
            path: id,
        }];
        let query = bound.update.lock_rows(&targets);
        assert!(query.sql.contains("ORDER BY t.\"id\" FOR UPDATE OF t"));
        assert_eq!(query.statement.condition_indexes, Some(vec![0]));
        assert_eq!(query.statement.parameter_count, 3);
        assert_eq!(query.statement.binding_element_count, 3);
        let snapshot = || {
            let mut p = path(ctx, key, &["T.a", "T.b"]);
            p.id = id;
            Snapshot {
                current: verified(ctx),
                paths: vec![p],
            }
        };
        let check = |s| bound.recheck(&Host(RefCell::new(Some(s))), &verified(ctx), &targets);
        check(snapshot()).unwrap();
        let mut s = snapshot();
        s.paths[0].grant.write.remove("T.b");
        s.paths.push(path(ctx, key, &["T.a", "T.b"]));
        assert_eq!(check(s), Err(Error::Forbidden));
        let mut s = snapshot();
        s.current.expires_at = UNIX_EPOCH;
        assert_eq!(check(s), Err(Error::Forbidden));
        let mut s = snapshot();
        s.paths[0].expires_at = UNIX_EPOCH;
        assert_eq!(check(s), Err(Error::Forbidden));
        let mut s = snapshot();
        s.current.context.revision = Uuid::new_v4();
        assert_eq!(check(s), Err(Error::Forbidden));
        let mut s = snapshot();
        s.paths[0].grant.filter.remove("T.flag");
        assert_eq!(check(s), Err(Error::Forbidden));
        let mut s = snapshot();
        s.paths[0] = path(ctx, Uuid::new_v4(), &["T.a", "T.b"]);
        s.paths[0].id = id;
        assert_eq!(check(s), Err(Error::Forbidden));
    }
}
