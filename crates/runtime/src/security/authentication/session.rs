//! 单进程受信宿主的一次设备代次。受理、裁决、续期与退出均须独占同一份状态。
//! 口令计算单独执行，不持有设备、账号或数据库锁。这里不产生可对外使用的令牌。
use super::{
    Authority, BoundAuthentication, Error, Intent, Result, Scope, VerifiedRequest,
    password::{Credential, Identity, Passwords, Verified},
};
use std::{
    collections::HashSet,
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

/// 由宿主核实原动作及受控证明后提供。各标识仅用于关联，不能作为持有证明。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Binding {
    pub attempt: Uuid,
    pub action: Uuid,
    pub device_generation: Uuid,
    pub proof_revision: Uuid,
    pub account_revision: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Start,
    Decide,
    Inspect,
    Adopt,
}

/// 入口须独立验证本次用途、账号绑定、动作及设备仍然有效，受理还须核实频率和剩余额度。
pub trait LoginAuthority: Authority {
    fn verify_login(
        &self,
        request: Self::Request,
        purpose: Purpose,
    ) -> Result<(VerifiedRequest, Binding)>;

    /// 在账号和设备的权威状态下核对原绑定仍属于同一主体，换绑再恢复也必须更新修订。
    fn current_binding(&self, binding: &Binding, identity: Identity) -> bool;
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Pending,
    Rejected,
    Committed,
}

/// 每次续期替换 generation，family 只用于同次登录及其所有后继的撤销。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Session {
    pub identity: Identity,
    pub family: Uuid,
    pub generation: Uuid,
    pub expires_at: SystemTime,
}

struct Attempt {
    owner: Uuid,
    binding: Binding,
    deadline: Instant,
    expires_at: SystemTime,
    outcome: Outcome,
}

/// 宿主按设备代次持有，不能为每次请求重建。受理额度涵盖中断、被替代和验证失败的请求。
pub struct Logins<A> {
    auth: BoundAuthentication<A>,
    device: Uuid,
    capacity: u16,
    attempts: HashSet<Uuid>,
    actions: HashSet<Uuid>,
    failures: u16,
    latest: Option<Attempt>,
    issued: Option<Issued>,
}

struct Issued {
    session: Session,
    credential_revision: Uuid,
    absolute_end: SystemTime,
    deadline: Instant,
    absolute_deadline: Instant,
    adopted: bool,
}

/// 不可复制。接受时取得唯一处理权，任务取消后原动作仍不得重新受理。
pub struct Work {
    owner: Uuid,
    scope: Scope,
    stored: Option<Credential>,
}

pub struct Decision {
    owner: Uuid,
    original: Option<Credential>,
    supported: bool,
    verified: Result<Verified>,
}

impl Work {
    pub(crate) fn accepted(owner: Uuid, scope: Scope, stored: Option<Credential>) -> Self {
        Self {
            owner,
            scope,
            stored,
        }
    }

    pub async fn verify(self, passwords: &Passwords, input: Vec<u8>) -> Decision {
        let stored = self.stored.as_ref().map(|c| (c, c.revision()));
        Decision {
            owner: self.owner,
            supported: self.stored.as_ref().is_none_or(|c| {
                c.record_version()
                    .is_some_and(|v| v.identity.scope == self.scope && passwords.accepts_record(v))
            }),
            verified: passwords.verify(self.scope, stored, input).await,
            original: self.stored,
        }
    }
}

impl Decision {
    // 占位计算不能把失效的原材料或已变化的绑定记成口令错误。
    pub(crate) fn resolve<A: LoginAuthority>(
        self,
        owner: Uuid,
        authority: &A,
        binding: &Binding,
        current: Option<&Credential>,
    ) -> Result<Option<Verified>> {
        if self.owner != owner {
            return Err(Error::Rejected);
        }
        self.check(authority, binding, current)?;
        match self.verified {
            Ok(proof) => Ok(Some(proof)),
            Err(Error::Rejected) => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn check<A: LoginAuthority>(
        &self,
        authority: &A,
        binding: &Binding,
        current: Option<&Credential>,
    ) -> Result<()> {
        match (&self.original, current) {
            (None, None) => Ok(()),
            (Some(old), Some(row))
                if self.supported
                    && row.unchanged(old)
                    && row
                        .active_identity()
                        .is_some_and(|id| authority.current_binding(binding, id)) =>
            {
                Ok(())
            }
            _ => Err(Error::Rejected),
        }
    }
}

impl<A: LoginAuthority> BoundAuthentication<A> {
    pub(crate) fn check_login(
        &self,
        request: A::Request,
        purpose: Purpose,
    ) -> Result<(VerifiedRequest, Binding)> {
        let (proof, b) = self.authority.verify_login(request, purpose)?;
        self.validate(Intent::LoginWithPassword, &proof)?;
        if [
            b.device_generation,
            b.attempt,
            b.action,
            b.proof_revision,
            b.account_revision,
        ]
        .iter()
        .any(Uuid::is_nil)
        {
            return Err(Error::Rejected);
        }
        Ok((proof, b))
    }
}

impl<A: LoginAuthority> Logins<A> {
    pub fn new(auth: BoundAuthentication<A>, device: Uuid, capacity: u16) -> Result<Self> {
        auth.approval
            .roots
            .operation(Intent::LoginWithPassword)
            .ok_or(Error::Rejected)?;
        if device.is_nil() || capacity == 0 {
            return Err(Error::InvalidInput);
        }
        Ok(Self {
            auth,
            device,
            capacity,
            attempts: HashSet::new(),
            actions: HashSet::new(),
            failures: 0,
            latest: None,
            issued: None,
        })
    }

    fn check(&self, request: A::Request, purpose: Purpose) -> Result<(Binding, SystemTime)> {
        let (proof, binding) = self.auth.check_login(request, purpose)?;
        if binding.device_generation != self.device {
            return Err(Error::Rejected);
        }
        Ok((binding, proof.expires_at.min(self.auth.approval.expires_at)))
    }

    pub fn start(&mut self, request: A::Request, credential: Option<&Credential>) -> Result<Work> {
        let (binding, expires_at) = self.check(request, Purpose::Start)?;
        let deadline = deadline(expires_at)?;
        if self.attempts.len() >= usize::from(self.capacity)
            || self.attempts.contains(&binding.attempt)
            || self.actions.contains(&binding.action)
        {
            return Err(Error::Rejected);
        }
        let owner = Uuid::new_v4();
        self.attempts.insert(binding.attempt);
        self.actions.insert(binding.action);
        self.issued = None;
        self.latest = Some(Attempt {
            owner,
            binding,
            deadline,
            expires_at,
            outcome: Outcome::Pending,
        });
        Ok(Work::accepted(
            owner,
            self.auth.approval.scope,
            credential.map(Credential::snapshot),
        ))
    }

    pub fn counts(&self) -> (usize, u16) {
        (self.attempts.len(), self.failures)
    }

    fn original(&self, request: A::Request, purpose: Purpose) -> Result<&Attempt> {
        let (binding, _) = self.check(request, purpose)?;
        self.latest
            .as_ref()
            .filter(|a| {
                a.binding == binding
                    && Instant::now() < a.deadline
                    && SystemTime::now() < a.expires_at
            })
            .ok_or(Error::Rejected)
    }

    /// 等待结束后，宿主在同一裁决临界区提供当前账号凭据和策略期限。
    pub fn decide(
        &mut self,
        request: A::Request,
        decision: Decision,
        credential: Option<&mut Credential>,
        lifetime: Duration,
        absolute_end: SystemTime,
    ) -> Result<Outcome> {
        let original = self.original(request, Purpose::Decide)?;
        if original.outcome != Outcome::Pending {
            return Err(Error::Rejected);
        }
        let verified = decision.resolve(
            original.owner,
            &self.auth.authority,
            &original.binding,
            credential.as_deref(),
        )?;
        if Instant::now() >= original.deadline || SystemTime::now() >= original.expires_at {
            return Err(Error::Rejected);
        }
        let attempt = self.latest.as_mut().ok_or(Error::Rejected)?;
        match verified {
            Some(proof) => {
                let current = credential.ok_or(Error::Rejected)?;
                let identity = current.active_identity().ok_or(Error::Rejected)?;
                let end = absolute_end.min(self.auth.approval.expires_at);
                let expires_at = expiry(SystemTime::now(), lifetime, end)?;
                let session_deadline = deadline(expires_at)?;
                let absolute_deadline = deadline(end)?;
                current.confirm(proof)?;
                let session = Session {
                    identity,
                    family: Uuid::new_v4(),
                    generation: Uuid::new_v4(),
                    expires_at,
                };
                self.issued = Some(Issued {
                    session,
                    credential_revision: current.revision(),
                    absolute_end: end,
                    absolute_deadline,
                    deadline: session_deadline.min(absolute_deadline),
                    adopted: false,
                });
                attempt.outcome = Outcome::Committed;
            }
            None => {
                self.failures += 1;
                attempt.outcome = Outcome::Rejected;
            }
        }
        Ok(attempt.outcome)
    }

    pub fn inspect(&self, request: A::Request) -> Result<Outcome> {
        Ok(self.original(request, Purpose::Inspect)?.outcome)
    }

    fn active(&self, current: &Credential) -> Result<&Issued> {
        let approval = &self.auth.approval;
        let original = self.latest.as_ref().ok_or(Error::Rejected)?;
        let live = self.auth.authority.current(approval.scope.application)?;
        self.issued
            .as_ref()
            .filter(|s| {
                &live == approval
                    && current.active_identity() == Some(s.session.identity)
                    && current.revision() == s.credential_revision
                    && self
                        .auth
                        .authority
                        .current_binding(&original.binding, s.session.identity)
                    && Instant::now() < s.deadline
                    && SystemTime::now() < s.session.expires_at
            })
            .ok_or(Error::Rejected)
    }

    /// 只允许本次尝试取得一次接管资格，设备实际接管须独立核对。
    pub fn adopt(&mut self, request: A::Request, current: &Credential) -> Result<Session> {
        if self.original(request, Purpose::Adopt)?.outcome != Outcome::Committed
            || self.active(current)?.adopted
        {
            return Err(Error::Rejected);
        }
        let issued = self.issued.as_mut().ok_or(Error::Rejected)?;
        issued.adopted = true;
        Ok(issued.session)
    }

    /// 传入的会话须由宿主先核实持有证明及用途，不能按客户端自报的代次构造。
    pub fn validate(&self, session: &Session, current: &Credential) -> Result<()> {
        let issued = self.active(current)?;
        if !issued.adopted || &issued.session != session {
            return Err(Error::Rejected);
        }
        Ok(())
    }

    pub fn renew(
        &mut self,
        session: &Session,
        current: &Credential,
        lifetime: Duration,
    ) -> Result<Session> {
        self.validate(session, current)?;
        let issued = self.issued.as_mut().ok_or(Error::Rejected)?;
        let now = SystemTime::now();
        if now >= session.expires_at || Instant::now() >= issued.deadline {
            return Err(Error::Rejected);
        }
        let expires_at = expiry(now, lifetime, issued.absolute_end)?;
        issued.deadline = deadline(expires_at)?.min(issued.absolute_deadline);
        issued.session.expires_at = expires_at;
        issued.session.generation = Uuid::new_v4();
        Ok(issued.session)
    }

    /// 退出按本次登录覆盖全部后继，旧登录的迟到请求不能退出另一登录。
    pub fn logout(&mut self, original: &Session) -> Result<()> {
        if self.issued.as_ref().is_none_or(|s| {
            s.session.family != original.family || s.session.identity != original.identity
        }) {
            return Err(Error::Rejected);
        }
        self.revoke();
        Ok(())
    }

    pub fn revoke(&mut self) {
        self.device = Uuid::nil();
        self.issued = None;
        self.latest = None;
    }
}

// 可信时钟前进或后退均不能延长已发放的期限。
fn deadline(end: SystemTime) -> Result<Instant> {
    let now = Instant::now();
    let remaining = end
        .duration_since(SystemTime::now())
        .map_err(|_| Error::Rejected)?;
    now.checked_add(remaining).ok_or(Error::InvalidInput)
}

fn expiry(now: SystemTime, lifetime: Duration, end: SystemTime) -> Result<SystemTime> {
    let expires_at = now
        .checked_add(lifetime)
        .ok_or(Error::InvalidInput)?
        .min(end);
    if expires_at <= now {
        return Err(Error::Rejected);
    }
    Ok(expires_at)
}
