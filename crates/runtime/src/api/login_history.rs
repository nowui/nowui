//! 应用重启后只读核对原登录尝试或登录短信投递。不能重新受理、继续裁决或接管会话。
use super::{
    Database, Error, Result,
    db::{Lease, Target},
    login_session::Issuer,
    password_login, sms,
};
use crate::api::capacity;
use crate::security::authentication::{
    Approval, Authority, BoundAuthentication, Scope, VerifiedRequest,
    session::{self, LoginAuthority, Outcome},
};
use deadpool_postgres::Pool;
use nowui_ir::ApiPlan;
use sms::delivery::{Destination, Status};
use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio_postgres::Transaction;
use uuid::Uuid;

/// 宿主从独立记录恢复原安装、连续历史代次与本次核对批准。
#[derive(Clone, PartialEq, Eq)]
pub struct History {
    pub installation_id: String,
    pub operation: Uuid,
    pub epoch: Uuid,
    pub revision: Uuid,
    pub expires_at: SystemTime,
}

pub trait HistoryAuthority: Authority {
    /// 须独立核实历史未回退、原证明可核对、当前安装与用途仍获准。缺证即返回 None。
    fn history(&self, approval: &Approval, operation: Uuid) -> Option<History>;

    /// 等锁和交付期间，按原动作、设备及证明修订重查本次核对权。
    fn allows_attempt(&self, proof: &VerifiedRequest, attempt: &Attempt) -> bool;
}

/// 仅允许按原申请和可信装配保存的原目的方查证。查证权不包含发送资格。
pub trait DeliveryHistory: HistoryAuthority {
    fn allows_delivery(
        &self,
        approval: &Approval,
        verification: Uuid,
        original: Destination,
    ) -> bool;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Delivery {
    NotAttempted,
    Unconfirmed(Uuid),
    Confirmed(Uuid, Status),
}

pub struct Reader<A> {
    auth: BoundAuthentication<A>,
    history: History,
    pool: Pool,
    target: Arc<Target>,
}

pub enum Attempt {
    Password(session::Binding),
    Sms(sms::Login),
}

impl<A: HistoryAuthority> Reader<A> {
    /// 仅使用原服务角色。首次调用和后续每次调用都在表锁内核实目标及安装。
    pub fn bind(
        plan: &mut ApiPlan,
        scope: Scope,
        authority: A,
        database: Database,
        history: History,
    ) -> Result<Self> {
        let auth = BoundAuthentication::bind(plan, scope, authority).map_err(|_| Error::Plan)?;
        let roots = auth.approval.roots;
        if ![roots.password, roots.sms, roots.send_code].contains(&history.operation)
            || history.epoch.is_nil()
            || history.revision.is_nil()
            || history.installation_id.len() != 64
            || !history
                .installation_id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(Error::Protection);
        }
        let (pool, target) = database.pool()?;
        let reader = Self {
            auth,
            history,
            pool,
            target,
        };
        reader.current()?;
        Ok(reader)
    }

    fn current(&self) -> Result<()> {
        let h = &self.history;
        let current = self
            .auth
            .authority
            .history(&self.auth.approval, h.operation);
        if current.as_ref() != Some(h) || h.expires_at <= SystemTime::now() || self.target.changed()
        {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    pub async fn inspect_password(&self, request: A::Request) -> Result<Option<Outcome>>
    where
        A: LoginAuthority,
    {
        if self.history.operation != self.auth.approval.roots.password {
            return Err(Error::Forbidden);
        }
        let (proof, binding) = self
            .auth
            .check_login(request, session::Purpose::Inspect)
            .map_err(|_| Error::Forbidden)?;
        self.inspect(proof, Attempt::Password(binding)).await
    }

    pub async fn inspect_sms(&self, request: A::Request) -> Result<Option<Outcome>>
    where
        A: sms::SmsAuthority,
    {
        if self.history.operation != self.auth.approval.roots.sms {
            return Err(Error::Forbidden);
        }
        let (proof, login) = self.auth.check_sms(request, sms::Purpose::Inspect)?;
        self.inspect(proof, Attempt::Sms(login)).await
    }

    async fn inspect(&self, proof: VerifiedRequest, attempt: Attempt) -> Result<Option<Outcome>> {
        let _permit = capacity::admit(&capacity::process().recovery, 0)?;
        capacity::read(self.inspect_once(proof, attempt)).await
    }

    async fn inspect_once(
        &self,
        proof: VerifiedRequest,
        attempt: Attempt,
    ) -> Result<Option<Outcome>> {
        let issuer = match attempt {
            Attempt::Password(_) => Issuer::Password,
            Attempt::Sms(_) => Issuer::Sms,
        };
        let recheck = || {
            if !self.auth.authority.allows_attempt(&proof, &attempt) {
                return Err(Error::Forbidden);
            }
            self.current()?;
            self.auth
                .validate(self.history.operation, &proof)
                .map_err(|_| Error::Forbidden)?;
            if self.history.expires_at <= SystemTime::now() || self.target.changed() {
                return Err(Error::Forbidden);
            }
            Ok(())
        };
        self.checked(issuer, recheck, async |tx| match attempt {
            Attempt::Password(b) => password_login::lookup(tx, &b).await,
            Attempt::Sms(l) => sms::lookup(tx, &l).await,
        })
        .await
    }

    /// 仅交付原尝试与渠道状态。查无记录、原尝试未确认或接收成功都不能推断已送达。
    pub async fn inspect_delivery(
        &self,
        verification: Uuid,
        original: Destination,
    ) -> Result<Option<Delivery>>
    where
        A: DeliveryHistory,
    {
        let _permit = capacity::admit(&capacity::process().recovery, 0)?;
        let approval = &self.auth.approval;
        if verification.is_nil()
            || !original.valid()
            || self.history.operation != approval.roots.send_code
        {
            return Err(Error::Forbidden);
        }
        let recheck = || {
            let auth = &self.auth.authority;
            if !auth.allows_delivery(approval, verification, original)
                || auth.current(approval.scope.application).as_ref().ok() != Some(approval)
                || approval.expires_at <= SystemTime::now()
            {
                return Err(Error::Forbidden);
            }
            self.current()
        };
        capacity::read(self.checked(Issuer::Sms, recheck, async |tx| {
            let Some(row) = tx
                .query_opt(
                    "SELECT delivery_attempt,status FROM login_delivery
                     WHERE verification=$1 AND provider=$2 AND binding=$3 AND template=$4",
                    &[
                        &verification,
                        &original.provider,
                        &original.binding,
                        &original.template,
                    ],
                )
                .await?
            else {
                return Ok(None);
            };
            Ok(Some(
                match (row.try_get(0)?, row.try_get::<_, Option<&str>>(1)?) {
                    (None, None) => Delivery::NotAttempted,
                    (Some(id), None) => Delivery::Unconfirmed(id),
                    (Some(id), Some(name)) => Delivery::Confirmed(id, Status::parse(name)?),
                    _ => return Err(Error::Protection),
                },
            ))
        }))
        .await
    }

    async fn checked<T>(
        &self,
        issuer: Issuer,
        recheck: impl Fn() -> Result<()>,
        read: impl AsyncFnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        recheck()?;
        let mut lease = tokio::time::timeout(Duration::from_secs(2), Lease::acquire(&self.pool))
            .await
            .map_err(|_| Error::Busy)??;
        let tx = lease
            .client()
            .build_transaction()
            .read_only(true)
            .start()
            .await?;
        issuer
            .check(
                &tx,
                &self.target,
                &self.auth.approval,
                &self.history.installation_id,
            )
            .await?;
        recheck()?;
        let result = read(&tx).await?;
        tx.commit().await?;
        lease.release();
        recheck()?;
        Ok(result)
    }
}
