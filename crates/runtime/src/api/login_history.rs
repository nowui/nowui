//! 应用重启后只读核对原登录尝试。不能重新受理、继续裁决或接管会话。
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
use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};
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
        if ![roots.password, roots.sms].contains(&history.operation)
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
        let result = match attempt {
            Attempt::Password(b) => password_login::lookup(&tx, &b).await?,
            Attempt::Sms(l) => sms::lookup(&tx, &l).await?,
        };
        tx.commit().await?;
        lease.release();
        recheck()?;
        Ok(result)
    }
}
