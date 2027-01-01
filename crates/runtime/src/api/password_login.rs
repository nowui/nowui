//! 受信宿主在独立空模式内验证口令登录事务。只记录内部会话，不交付设备凭据。
//! 宿主须为同一认证域共用计算预算，并将停用、换绑、额度和设备撤销与相应行锁协调。
mod install;
use super::login_session::{Issuer, Purpose as SessionPurpose, Request, SessionAuthority};
use super::{
    Database, Error, Result,
    db::{Lease, Target},
};
use crate::api::capacity;
use crate::security::authentication::session::Session;
use crate::security::{
    self,
    authentication::{
        BoundAuthentication, Intent, Scope, VerifiedRequest,
        password::{Credential, Passwords, RecordVersion, storage},
        session::{self, Binding, LoginAuthority, Outcome, Purpose},
    },
};
use deadpool_postgres::Pool;
use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};
use tokio_postgres::Transaction;
use uuid::Uuid;

/// 本次安装内设备和账号分别累计，取消、替代和未知结果都不补回受理额度。
pub struct Policy {
    pub attempts: u16,
    pub failures: u16,
    pub passwords: Arc<Passwords>,
}

pub struct Seed {
    pub account_revision: Uuid,
    pub credential: Credential,
}

pub struct PasswordLogin<A> {
    auth: BoundAuthentication<A>,
    policy: Policy,
    pool: Pool,
    target: Arc<Target>,
    catalog: String,
}

struct Accepted {
    target: Arc<Target>,
    binding: Binding,
    owner: Uuid,
    version: Option<RecordVersion>,
    expires_at: SystemTime,
    deadline: Instant,
}

impl Accepted {
    fn live(&self) -> bool {
        SystemTime::now() < self.expires_at && Instant::now() < self.deadline
    }
}

/// 只在受理已提交且连接已释放后返回。取消后不转移处理权。
pub struct Work {
    accepted: Accepted,
    work: session::Work,
    passwords: Arc<Passwords>,
}

pub struct Decision {
    accepted: Accepted,
    result: session::Decision,
}

impl Work {
    pub async fn verify(self, input: Vec<u8>) -> Decision {
        Decision {
            accepted: self.accepted,
            result: self.work.verify(&self.passwords, input).await,
        }
    }
}

fn denied(error: security::Error) -> Error {
    match error {
        security::Error::Unavailable => Error::Busy,
        security::Error::InvalidInput => Error::Input,
        security::Error::Rejected => Error::Forbidden,
    }
}

fn one(count: u64) -> Result<()> {
    if count == 1 {
        Ok(())
    } else {
        Err(Error::Forbidden)
    }
}

impl<A: LoginAuthority + SessionAuthority> PasswordLogin<A> {
    pub async fn session(
        &self,
        request: A::Request,
        purpose: SessionPurpose,
    ) -> Result<Option<Session>> {
        let _permit = capacity::admit(&capacity::process().online, 0)?;
        capacity::Deadline::run(async |deadline| {
            self.session_once(request, purpose, deadline).await
        })
        .await
    }

    async fn session_once(
        &self,
        request: A::Request,
        purpose: SessionPurpose,
        deadline: &mut capacity::Deadline,
    ) -> Result<Option<Session>> {
        let action = Request::verify(&self.auth, Issuer::Password, request, purpose)?;
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        let result = action.execute(tx, deadline).await?;
        lease.release();
        Ok(result)
    }
}

impl<A: LoginAuthority> PasswordLogin<A> {
    async fn acquire(&self) -> Result<Lease> {
        tokio::time::timeout(Duration::from_secs(2), Lease::acquire(&self.pool))
            .await
            .map_err(|_| Error::Busy)?
    }

    fn check_current(
        &self,
        proof: &VerifiedRequest,
        b: &Binding,
        v: Option<RecordVersion>,
    ) -> Result<()> {
        self.auth
            .validate(Intent::LoginWithPassword, proof)
            .map_err(denied)?;
        if v.is_some_and(|v| !self.auth.authority.current_binding(b, v.identity)) {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    async fn account(&self, tx: &Transaction<'_>, b: &Binding) -> Result<Option<Credential>> {
        storage::lock(
            tx,
            b.account_revision,
            self.auth.approval.scope,
            &self.policy.passwords,
            self.policy.failures,
        )
        .await
    }

    pub async fn start(&self, request: A::Request) -> Result<Work> {
        let _permit = capacity::admit(&capacity::process().online, 0)?;
        capacity::Deadline::run(async |deadline| self.start_once(request, deadline).await).await
    }

    async fn start_once(
        &self,
        request: A::Request,
        deadline: &mut capacity::Deadline,
    ) -> Result<Work> {
        let (proof, b) = self
            .auth
            .check_login(request, Purpose::Start)
            .map_err(denied)?;
        let expires_at = proof.expires_at.min(self.auth.approval.expires_at);
        let now = Instant::now();
        let proof_deadline = now
            .checked_add(
                expires_at
                    .duration_since(SystemTime::now())
                    .map_err(|_| Error::Forbidden)?,
            )
            .ok_or(Error::Forbidden)?;
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        // 所有受理和裁决先锁设备再锁账号。不存在的账号同样占用设备额度并执行占位计算。
        one(tx
            .execute(
                "INSERT INTO password_device AS d (device,latest,admitted) VALUES ($1,$2,1)
                 ON CONFLICT (device) DO UPDATE SET latest=$2,admitted=d.admitted+1
                 WHERE d.admitted<$3 AND d.failures<$4",
                &[
                    &b.device_generation,
                    &b.attempt,
                    &i32::from(self.policy.attempts),
                    &i32::from(self.policy.failures),
                ],
            )
            .await?)?;
        let row = self.account(&tx, &b).await?;
        let version = row.as_ref().and_then(Credential::record_version);
        if version.is_some() {
            one(tx
                .execute(
                    "UPDATE password_account SET admitted=admitted+1
                 WHERE account=$1 AND admitted<$2",
                    &[&b.account_revision, &i32::from(self.policy.attempts)],
                )
                .await?)?;
        }
        let owner = Uuid::new_v4();
        let accepted = Accepted {
            target: self.target.clone(),
            binding: b,
            owner,
            version,
            expires_at,
            deadline: proof_deadline,
        };
        one(tx
            .execute(
                "INSERT INTO password_attempt
                 (attempt,action,device,proof,account,revision,generation,owner,expires_at)
                 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz WHERE $9>clock_timestamp() ON CONFLICT DO NOTHING",
                &[
                    &b.attempt,
                    &b.action,
                    &b.device_generation,
                    &b.proof_revision,
                    &b.account_revision,
                    &version.map(|v| v.revision),
                    &version.map(|v| v.generation),
                    &owner,
                    &expires_at,
                ],
            )
            .await?)?;
        let current = || {
            self.check_current(&proof, &b, version)?;
            if !accepted.live() || self.target.changed() {
                return Err(Error::Forbidden);
            }
            Ok(())
        };
        current()?;
        deadline.dispatch()?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        lease.release();
        // 已受理的尝试仍占原额度。确认期间失效时不移交验证材料。
        current()?;
        Ok(Work {
            accepted,
            work: session::Work::accepted(owner, self.auth.approval.scope, row),
            passwords: self.policy.passwords.clone(),
        })
    }

    /// 重入后在设备和账号锁内读取原行。只有明确的验证不匹配才增加失败次数。
    pub async fn decide(
        &self,
        request: A::Request,
        decision: Decision,
        session_end: SystemTime,
    ) -> Result<Outcome> {
        let _permit = capacity::admit(&capacity::process().online, 0)?;
        capacity::Deadline::run(async |deadline| {
            self.decide_once(request, decision, session_end, deadline)
                .await
        })
        .await
    }

    async fn decide_once(
        &self,
        request: A::Request,
        decision: Decision,
        session_end: SystemTime,
        deadline: &mut capacity::Deadline,
    ) -> Result<Outcome> {
        let (proof, b) = self
            .auth
            .check_login(request, Purpose::Decide)
            .map_err(denied)?;
        let a = decision.accepted;
        if !Arc::ptr_eq(&a.target, &self.target) || a.binding != b || !a.live() {
            return Err(Error::Forbidden);
        }
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        tx.query_opt(
            "SELECT 1 FROM password_device
             WHERE device=$1 AND latest=$2 AND failures<$3 FOR UPDATE",
            &[
                &b.device_generation,
                &b.attempt,
                &i32::from(self.policy.failures),
            ],
        )
        .await?
        .ok_or(Error::Forbidden)?;
        let mut row = self.account(&tx, &b).await?;
        if row.as_ref().and_then(Credential::record_version) != a.version {
            return Err(Error::Forbidden);
        }
        let verified = decision
            .result
            .resolve(a.owner, &self.auth.authority, &b, row.as_ref())
            .map_err(denied)?;
        let matched = verified.is_some();
        one(tx
            .execute(
                "UPDATE password_attempt SET decided_at=clock_timestamp(),matched=$1
                 WHERE attempt=$2 AND action=$3 AND device=$4 AND proof=$5 AND account=$6 AND owner=$7
                 AND revision IS NOT DISTINCT FROM $8 AND generation IS NOT DISTINCT FROM $9
                 AND matched IS NULL AND expires_at>clock_timestamp()",
                &[
                    &matched,
                    &b.attempt,
                    &b.action,
                    &b.device_generation,
                    &b.proof_revision,
                    &b.account_revision,
                    &a.owner,
                    &a.version.map(|v| v.revision),
                    &a.version.map(|v| v.generation),
                ],
            )
            .await?)?;
        let end = session_end.min(self.auth.approval.expires_at);
        let outcome = if let Some(success) = verified {
            let current = row.as_mut().ok_or(Error::Protection)?;
            let v = a.version.ok_or(Error::Protection)?;
            current.confirm(success).map_err(denied)?;
            storage::upgrade(&tx, b.account_revision, v, current).await?;
            one(tx
                .execute(
                    "INSERT INTO password_session
                 (attempt,subject,revision,family,generation,expires_at)
                 SELECT $1,$2,$3,$4,$5,$6::timestamptz WHERE $6>clock_timestamp()",
                    &[
                        &b.attempt,
                        &v.identity.subject,
                        &v.revision,
                        &Uuid::new_v4(),
                        &Uuid::new_v4(),
                        &end,
                    ],
                )
                .await?)?;
            Outcome::Committed
        } else {
            one(tx
                .execute(
                    "UPDATE password_device SET failures=failures+1 WHERE device=$1",
                    &[&b.device_generation],
                )
                .await?)?;
            if a.version.is_some() {
                one(tx
                    .execute(
                        "UPDATE password_account SET failures=failures+1 WHERE account=$1",
                        &[&b.account_revision],
                    )
                    .await?)?;
            }
            Outcome::Rejected
        };
        self.check_current(&proof, &b, a.version)?;
        if !a.live() || matched && end <= SystemTime::now() {
            return Err(Error::Forbidden);
        }
        deadline.dispatch()?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        lease.release();
        Ok(outcome)
    }

    /// 核实原尝试的历史终态，不证明当前会话有效，不重新登录或签发。
    pub async fn inspect(&self, request: A::Request) -> Result<Option<Outcome>> {
        let _permit = capacity::admit(&capacity::process().recovery, 0)?;
        capacity::read(self.inspect_once(request)).await
    }

    async fn inspect_once(&self, request: A::Request) -> Result<Option<Outcome>> {
        let (proof, b) = self
            .auth
            .check_login(request, Purpose::Inspect)
            .map_err(denied)?;
        let mut lease = self.acquire().await?;
        let tx = lease
            .client()
            .build_transaction()
            .read_only(true)
            .start()
            .await?;
        self.check(&tx).await?;
        let result = lookup(&tx, &b).await?;
        tx.commit().await?;
        lease.release();
        self.auth
            .validate(Intent::LoginWithPassword, &proof)
            .map_err(denied)?;
        Ok(result)
    }
}

pub(super) async fn lookup(tx: &Transaction<'_>, b: &Binding) -> Result<Option<Outcome>> {
    let row = tx
            .query_opt(
                "SELECT a.matched,s.attempt IS NOT NULL,s.revision IS NOT DISTINCT FROM a.revision
                 FROM password_attempt a LEFT JOIN password_session s USING(attempt)
                 WHERE a.attempt=$1 AND a.action=$2 AND a.device=$3 AND a.proof=$4 AND a.account=$5",
                &[
                    &b.attempt,
                    &b.action,
                    &b.device_generation,
                    &b.proof_revision,
                    &b.account_revision,
                ],
            )
            .await?;
    row.map(|r| terminal(r.try_get(0)?, r.try_get(1)?, r.try_get(2)?))
        .transpose()
}

fn terminal(matched: Option<bool>, issued: bool, same_revision: bool) -> Result<Outcome> {
    match (matched, issued, same_revision) {
        (None, false, _) => Ok(Outcome::Pending),
        (Some(false), false, _) => Ok(Outcome::Rejected),
        (Some(true), true, true) => Ok(Outcome::Committed),
        _ => Err(Error::Protection),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_requires_consistent_attempt_and_session() {
        assert!(terminal(None, false, false) == Ok(Outcome::Pending));
        assert!(terminal(Some(false), false, false) == Ok(Outcome::Rejected));
        assert!(terminal(Some(true), true, true) == Ok(Outcome::Committed));
        for (matched, issued, same) in [
            (None, true, true),
            (Some(false), true, true),
            (Some(true), false, false),
            (Some(true), true, false),
        ] {
            assert!(terminal(matched, issued, same) == Err(Error::Protection));
        }
    }

    #[test]
    fn no_ambiguous_row_count_or_provider_error_means_a_mismatch() {
        assert_eq!(one(1), Ok(()));
        assert!(one(0).is_err());
        assert!(one(2).is_err());
        assert_eq!(denied(security::Error::Unavailable), Error::Busy);
        assert_eq!(denied(security::Error::InvalidInput), Error::Input);
        assert_eq!(denied(security::Error::Rejected), Error::Forbidden);
    }
}
