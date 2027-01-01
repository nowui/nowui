//! 请求借用本轮核验，复核取得写锁后再换保护连接。失效的结论不可重新启用。
use deadpool_postgres::Pool;
use nowui_ir::{Operation, quote_identifier};
use serde::Serialize;
use serde_json::json;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::RwLockReadGuard;
use tokio::time::{timeout, timeout_at};
use tokio_postgres::types::Type;

use super::{
    Api, Error, Report, Result, Trace,
    db::{Lease, Target},
    trace::Verification,
};

const VALID_FOR: Duration = Duration::from_secs(4);
const REFRESH_LIMIT: Duration = Duration::from_secs(6);
const CONFIRM_LIMIT: Duration = Duration::from_secs(1);

pub(super) type Invalidation = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Failure {
    GuardClosed,
    GuardUnconfirmed,
    Expired,
    TargetChanged,
    RefreshTimeout,
    RefreshFailed,
}

impl Failure {
    fn detect(target_changed: bool, guard_open: bool, expires: Instant) -> Option<Self> {
        if target_changed {
            Some(Self::TargetChanged)
        } else if !guard_open {
            Some(Self::GuardClosed)
        } else if Instant::now() >= expires {
            Some(Self::Expired)
        } else {
            None
        }
    }

    // 失效发生在观察时刻或更早。事件不能顶替原报告，不能据此推算准确断连时间。
    fn record(self, emit: &Invalidation, build: &str, previous: Option<&str>) {
        let observed = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .ok();
        emit(
            json!({
                "kind": "protectionInvalidated",
                "buildId": build,
                "previousVerificationId": previous,
                "reason": self,
                "observedAtUnixMs": observed.map(|d| d.as_millis())
            })
            .to_string(),
        );
    }
}

#[derive(Default)]
pub(super) struct State {
    active: Option<Admission>,
    failure: Option<Failure>,
}

pub(super) struct Admission {
    guard: Lease,
    target: Arc<Target>,
    expires: Instant,
    report: Report,
    failure: OnceLock<Failure>,
    invalidation: Invalidation,
}

// 只统计实发的提交前确认。开始等待结果后，即使超时或被取消也保留这次调用。
async fn confirm_before(
    trace: &mut Trace,
    limit: Duration,
    probe: impl Future<Output = bool>,
) -> bool {
    trace.protection_check_count += 1;
    timeout(limit, probe).await.unwrap_or(false)
}

impl Admission {
    fn revoke(&self, reason: Failure) -> Failure {
        // 先阻止所有在途请求继续，再写入一次失效记录。
        if self.failure.set(reason).is_ok() {
            reason.record(
                &self.invalidation,
                &self.report.build_id,
                Some(&self.report.verification_id),
            );
        }
        *self.failure.get().expect("已经撤销准入")
    }

    pub(super) fn failure(&self) -> Option<Failure> {
        if let Some(reason) = self.failure.get() {
            return Some(*reason);
        }
        Failure::detect(self.target.changed(), self.guard.is_open(), self.expires)
            .map(|reason| self.revoke(reason))
    }

    pub fn check(&self, trace: &mut Trace) -> Result<()> {
        if let Some(reason) = self.failure() {
            trace.protection_failure = Some(reason);
            return Err(Error::Protection);
        }
        Ok(())
    }

    pub async fn acquire(&self, pool: &Pool, trace: &mut Trace) -> Result<Lease> {
        let requested = Instant::now();
        let mut connection = Lease::acquire(pool).await;
        if let Ok(lease) = &mut connection {
            lease.observe(&mut trace.connection, requested);
        }
        // 新连接的环境核对即使失败，也可能已撤销所有旧连接的准入。
        if self.target.changed() {
            pool.close();
        }
        self.check(trace)?;
        connection
    }

    // 每次根写入仅确认一次。原保护事务仍须持有同一快照，响应前后都检查本地状态。
    pub async fn confirm(&self, trace: &mut Trace) -> Result<()> {
        self.check(trace)?;
        let probe = async {
            let sql =
                "SELECT transaction_timestamp()::text = $1 AND pg_current_snapshot()::text = $2";
            self.guard
                .shared()
                .query_typed_one(
                    sql,
                    &[
                        (&self.report.checked_at, Type::TEXT),
                        (&self.report.snapshot, Type::TEXT),
                    ],
                )
                .await
                .and_then(|row| row.try_get(0))
                .unwrap_or(false)
        };
        let confirmed = confirm_before(trace, CONFIRM_LIMIT, probe).await;
        self.check(trace)?;
        if !confirmed {
            trace.protection_failure = Some(self.revoke(Failure::GuardUnconfirmed));
            return Err(Error::Protection);
        }
        Ok(())
    }
}

impl Api {
    /// 指定本实例的失效事件出口。回调在撤销准入后同步调用，只可非阻塞地转交原 JSON 行。
    pub fn on_protection_invalidated(
        mut self,
        emit: impl Fn(String) + Send + Sync + 'static,
    ) -> Self {
        self.invalidation = Arc::new(emit);
        if let Some(active) = &mut self.admission.get_mut().active {
            active.invalidation = self.invalidation.clone();
        }
        self
    }

    pub(super) async fn authorize(
        &self,
        operation: &Operation,
        trace: &mut Trace,
    ) -> Result<RwLockReadGuard<'_, Admission>> {
        trace.verification = Verification::Unavailable;
        let state = self.admission.read().await;
        let active = RwLockReadGuard::try_map(state, |s| s.active.as_ref()).map_err(|state| {
            trace.protection_failure = state.failure;
            Error::Protection
        })?;
        active.check(trace)?;
        let allowed = !active.report.blocked_operations.contains(&operation.id);
        trace.verification = Verification::Checked {
            verification_id: active.report.verification_id.clone(),
            verification_allowed: allowed,
        };
        if !allowed {
            return Err(Error::Protection);
        }
        Ok(active)
    }

    // 缓存任务已释放原读锁。交付不能借用刷新后的新报告，也不等待刷新结束。
    pub(super) fn check_cache_delivery(&self, trace: &mut Trace) -> Result<()> {
        let state = self.admission.try_read().map_err(|_| Error::Busy)?;
        let active = state.active.as_ref().ok_or(Error::Protection)?;
        if !matches!(&trace.verification, Verification::Checked {
            verification_id, verification_allowed: true
        } if verification_id == &active.report.verification_id)
        {
            return Err(Error::Protection);
        }
        active.check(trace)
    }

    async fn renew(&self, old: Option<Admission>) -> Result<Admission> {
        if self.target.changed() {
            return Err(Error::Protection);
        }
        let previous = if let Some(mut old) = old {
            old.guard.client().batch_execute("ROLLBACK").await?;
            old.guard.release();
            Some(old.report)
        } else {
            None
        };
        let mut guard = Lease::acquire(&self.pool).await?;
        let mut tables: Vec<_> = self
            .storage_models()
            .map(|m| quote_identifier(&m.table))
            .collect();
        let collection = self.collection_version.is_some();
        let read_only_build = !collection && guard.shared().query_one(
            "SELECT NOT has_table_privilege('__nowui_build','UPDATE, DELETE, TRUNCATE, MAINTAIN')",
            &[],
        ).await?.try_get(0)?;
        let lock = guard_sql(&mut tables, collection, read_only_build);
        guard.client().batch_execute(&lock).await?;
        let report = self.inspect(guard.client(), previous.as_ref()).await?;
        if self.target.changed() || !guard.is_open() {
            return Err(Error::Protection);
        }
        Ok(Admission {
            guard,
            target: self.target.clone(),
            expires: Instant::now() + VALID_FOR,
            report,
            failure: OnceLock::new(),
            invalidation: self.invalidation.clone(),
        })
    }

    /// 等本进程在途请求结束，先撤旧再限时核验。失效后须完整复查，不沿用旧存量结论。
    pub async fn refresh(&self) -> Result<Report> {
        let deadline = tokio::time::Instant::now() + REFRESH_LIMIT;
        let Ok(mut state) = timeout_at(deadline, self.admission.write()).await else {
            // 等待旧请求已经用尽期限。持有旧报告的请求也不能继续提交。
            if let Ok(state) = self.admission.try_read()
                && let Some(active) = &state.active
            {
                active.revoke(Failure::RefreshTimeout);
            } else {
                Failure::RefreshTimeout.record(&self.invalidation, &self.plan.build_id, None);
            }
            return Err(Error::Protection);
        };
        let old = state.active.take();
        if let Some(reason) = old.as_ref().and_then(Admission::failure) {
            state.failure = Some(reason);
        }
        let old = old.filter(|_| state.failure.is_none());
        let previous = old.as_ref().map(|a| a.report.verification_id.clone());
        let reason = match timeout_at(deadline, self.renew(old)).await {
            Ok(Ok(active)) if tokio::time::Instant::now() < deadline => {
                let report = active.report.clone();
                state.active = Some(active);
                state.failure = None;
                return Ok(report);
            }
            Ok(Ok(_)) | Err(_) => Failure::RefreshTimeout,
            Ok(Err(_)) if self.target.changed() => Failure::TargetChanged,
            Ok(Err(_)) => Failure::RefreshFailed,
        };
        if self.target.changed() {
            self.pool.close();
        }
        if state.failure != Some(reason) {
            reason.record(&self.invalidation, &self.plan.build_id, previous.as_deref());
        }
        state.failure = Some(reason);
        Err(Error::Protection)
    }
}

// 独立所有者的部署表只授予 SELECT。ACCESS SHARE 与迁移的 ACCESS EXCLUSIVE 互斥。
// 业务表、原有自建表和集合版本部署继续持原锁。
fn guard_sql(tables: &mut Vec<String>, collection: bool, read_only_build: bool) -> String {
    let mut sql = String::from("BEGIN; ");
    if read_only_build && !collection {
        sql.push_str("LOCK TABLE ONLY __nowui_build IN ACCESS SHARE MODE; ");
    } else {
        tables.push(quote_identifier("__nowui_build"));
    }
    if collection {
        tables.push(quote_identifier(super::collection::TABLE));
    }
    tables.sort();
    sql.push_str(&format!(
        "LOCK TABLE {} IN SHARE UPDATE EXCLUSIVE MODE;
         SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;
         SET LOCAL idle_in_transaction_session_timeout = '15s'",
        tables.join(", ")
    ));
    sql
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalidation_keeps_the_original_report_or_explicitly_has_none() {
        let (lines, received) = std::sync::mpsc::sync_channel(2);
        let emit: Invalidation = Arc::new(move |line| lines.try_send(line).unwrap());
        Failure::GuardClosed.record(&emit, "build", Some("original"));
        Failure::RefreshTimeout.record(&emit, "build", None);
        for (reason, previous) in [("guardClosed", Some("original")), ("refreshTimeout", None)] {
            let event: serde_json::Value =
                serde_json::from_str(&received.try_recv().unwrap()).unwrap();
            assert_eq!(event["kind"], "protectionInvalidated");
            assert_eq!(event["buildId"], "build");
            assert_eq!(event["reason"], reason);
            assert_eq!(event.get("previousVerificationId"), Some(&json!(previous)));
            assert!(event["observedAtUnixMs"].is_u64());
        }
    }

    #[test]
    fn only_a_read_only_deployment_uses_the_weaker_lock() {
        for (collection, read_only) in [(false, false), (false, true), (true, false)] {
            let mut tables = vec![quote_identifier("t")];
            let sql = guard_sql(&mut tables, collection, read_only);
            assert_eq!(sql.matches("__nowui_build").count(), 1);
            assert_eq!(sql.contains("IN ACCESS SHARE MODE"), read_only);
            assert_eq!(sql.contains(super::super::collection::TABLE), collection);
            assert!(sql.contains(r#""t" IN SHARE UPDATE EXCLUSIVE MODE"#));
        }
    }

    #[test]
    fn timed_out_confirmation_counts_once_separately_from_business_calls() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let mut trace = Trace::start("build", "operation");
        let confirmed = runtime.block_on(confirm_before(
            &mut trace,
            Duration::ZERO,
            std::future::pending(),
        ));
        assert!(!confirmed);
        assert_eq!(trace.protection_check_count, 1);
        assert_eq!(trace.driver_call_count, 0);
        assert_eq!(trace.sql_count, 0);
    }

    #[test]
    fn expiry_and_disconnection_are_independent_of_target_identity() {
        let valid = Instant::now() + VALID_FOR;
        assert_eq!(Failure::detect(false, true, valid), None);
        assert_eq!(
            Failure::detect(false, false, valid),
            Some(Failure::GuardClosed)
        );
        assert_eq!(
            Failure::detect(true, true, valid),
            Some(Failure::TargetChanged)
        );
        assert_eq!(
            Failure::detect(false, true, Instant::now()),
            Some(Failure::Expired)
        );
    }
}
