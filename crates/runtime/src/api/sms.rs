//! 仅供受信宿主在独立空模式下核对短信登录事务。这里不接收号码、验证码或设备凭据。
mod attempt;
pub mod delivery;
mod install;
use super::login_session::{Issuer, Purpose as SessionPurpose, Request, SessionAuthority};
use crate::api::capacity;
use crate::security::authentication::session::Session;

use super::{
    Database, Error, Result,
    db::{Lease, Target},
};
use crate::security::{
    self,
    authentication::{Authority, BoundAuthentication, Intent, Scope, VerifiedRequest},
};
use deadpool_postgres::Pool;
use std::{sync::Arc, time::SystemTime};
use uuid::Uuid;

pub use attempt::Work;
pub(super) use attempt::lookup;

/// 目标、账号及其不可复用的绑定修订来自 IAM 的同一条有效记录。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Binding {
    pub target: Uuid,
    pub subject: Uuid,
    pub revision: Uuid,
}

impl Binding {
    fn valid(&self) -> bool {
        !self.target.is_nil() && !self.subject.is_nil() && !self.revision.is_nil()
    }
}

/// 引用只指向本申请的限时受保护材料。登记前由受信端独立核实渠道、目标及有效期。
pub struct Issue {
    pub binding: Binding,
    pub request: Uuid,
    pub material: Uuid,
    pub expires_at: SystemTime,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Login {
    pub verification: Uuid,
    pub attempt: Uuid,
    pub action: Uuid,
    pub device: Uuid,
    pub proof: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Start,
    Decide,
    Inspect,
}

/// 同一目标的安装期总预算。重发、取消和过期不补回已占额度。
pub struct Policy {
    pub requests: u16,
    pub attempts: u16,
    pub failures: u16,
    pub min_interval_ms: u32,
}

impl Policy {
    fn validate(&self) -> Result<()> {
        if self.requests == 0
            || self.failures == 0
            || self.attempts < self.failures
            || self.min_interval_ms == 0
        {
            return Err(Error::Plan);
        }
        Ok(())
    }
}

/// 每次核实请求、防护、用途和范围。申请定位标识本身不能证明资格。
pub trait SmsAuthority: Authority {
    type Decision;
    fn issue(&self, request: Self::Request) -> security::Result<(VerifiedRequest, Issue)>;
    /// 仅供核实待发状态的受信服务使用，须按当前应用、认证域和登录用途独立授权。
    fn pending(&self, request: Self::Request) -> security::Result<(VerifiedRequest, Uuid)>;
    fn login(
        &self,
        request: Self::Request,
        purpose: Purpose,
    ) -> security::Result<(VerifiedRequest, Login)>;
    /// 仅对本次原申请和尝试核实受保护提供方的结果。无法确认时返回错误，不计为验证失败。
    fn confirm(&self, work: &Work, decision: Self::Decision) -> security::Result<bool>;
    /// 受信端在绑定变更、停用和撤销时须与数据库的同一目标行协调。
    fn current_binding(&self, binding: Binding) -> bool;
}

pub struct Sms<A> {
    auth: BoundAuthentication<A>,
    policy: Policy,
    routes: std::collections::BTreeMap<Uuid, delivery::Destination>,
    pool: Pool,
    target: Arc<Target>,
    catalog: String,
}

impl<A: SmsAuthority + SessionAuthority> Sms<A> {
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
        let action = Request::verify(&self.auth, Issuer::Sms, request, purpose)?;
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        let result = action.execute(tx, deadline).await?;
        lease.release();
        Ok(result)
    }
}

impl<A: SmsAuthority> Sms<A> {
    fn validate(&self, intent: Intent, proof: &VerifiedRequest) -> Result<()> {
        self.auth
            .validate(intent, proof)
            .map_err(|_| Error::Forbidden)
    }

    async fn acquire(&self) -> Result<Lease> {
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            Lease::acquire(&self.pool),
        )
        .await
        .map_err(|_| Error::Busy)?
    }
}

impl<A: delivery::Routing> Sms<A> {
    /// 替换有效代次和创建待发记录一同提交。仅返回申请定位。此处没有发送动作。
    pub async fn issue(&self, request: A::Request) -> Result<Uuid> {
        let _permit = capacity::admit(&capacity::process().online, 0)?;
        capacity::Deadline::run(async |deadline| self.issue_once(request, deadline).await).await
    }

    async fn issue_once(
        &self,
        request: A::Request,
        deadline: &mut capacity::Deadline,
    ) -> Result<Uuid> {
        let (proof, issue) = self
            .auth
            .authority
            .issue(request)
            .map_err(|_| Error::Forbidden)?;
        self.validate(Intent::SendLoginCode, &proof)?;
        let b = issue.binding;
        let end = issue.expires_at.min(self.auth.approval.expires_at);
        if !b.valid()
            || issue.request.is_nil()
            || issue.material.is_nil()
            || end <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }

        let route = self.destination(b)?;
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        tx.query_opt(
            "SELECT 1 FROM login_binding WHERE target=$1 FOR UPDATE",
            &[&b.target],
        )
        .await?
        .ok_or(Error::Forbidden)?;
        let id = Uuid::new_v4();
        let policy = &self.policy;
        let changed = tx.execute("UPDATE login_binding
            SET requests=requests+1, active=$4, issued_at=clock_timestamp()
            WHERE target=$1 AND subject=$2 AND revision=$3 AND $5::timestamptz>clock_timestamp()
              AND requests<$6 AND admitted<$7 AND failures<$8
              AND (issued_at IS NULL OR issued_at + $9::float8 * interval '1 millisecond' <= clock_timestamp())",
            &[&b.target,&b.subject,&b.revision,&id,&end,&i32::from(policy.requests),
              &i32::from(policy.attempts),&i32::from(policy.failures),&f64::from(policy.min_interval_ms)]).await?;
        if changed != 1 {
            return Err(Error::Forbidden);
        }
        tx.execute(
            "INSERT INTO login_delivery
             (verification,request,target,subject,revision,material,expires_at,provider,binding,template)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
            &[&id, &issue.request, &b.target, &b.subject, &b.revision, &issue.material, &end,
              &route.provider, &route.binding, &route.template],
        ).await?;
        let current = || {
            self.validate(Intent::SendLoginCode, &proof)?;
            if !self.auth.authority.current_binding(b)
                || self.destination(b)? != route
                || end <= SystemTime::now()
                || self.target.changed()
            {
                return Err(Error::Forbidden);
            }
            Ok(())
        };
        current()?;
        deadline.dispatch()?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        lease.release();
        // 确认后拒交定位不撤销已登记的申请，不能据此重发。
        current()?;
        Ok(id)
    }
}
