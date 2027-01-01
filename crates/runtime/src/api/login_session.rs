//! 同一次登录只允许一次接管。续期按当前代次串行，退出按原族覆盖后继。
//! 宿主独立核实设备、持有证明和入口用途。下面的内部标识不能充当凭据。
use super::{Error, Result};
use crate::security::{
    self,
    authentication::{
        Authority, BoundAuthentication, Intent, VerifiedRequest, password::Identity,
        session::Session,
    },
};
use deadpool_postgres::Transaction;
use std::time::{Duration, SystemTime};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Adopt,
    Validate,
    Renew,
    Logout,
}

pub struct Proof {
    /// operation 为原登录根。宿主须先按本次实际请求核来源和用途。
    pub source: VerifiedRequest,
    pub attempt: Uuid,
    pub action: Uuid,
    pub device: Uuid,
    pub proof_revision: Uuid,
    /// 接管要求原尝试证明，其他用途要求已核实的持有证明。
    pub original: Option<Session>,
}

pub trait SessionAuthority: Authority {
    fn verify_session(&self, request: Self::Request, purpose: Purpose) -> security::Result<Proof>;

    /// 等锁后与最终交付前重查原设备、绑定、用途和授权修订。退出按原族核权。
    fn current_session(
        &self,
        proof: &Proof,
        purpose: Purpose,
        identity: Identity,
        binding_revision: Uuid,
    ) -> bool;

    /// 交付前按实际返回的族和代次核实当前设备。拒交不撤销已提交的变更。
    fn deliver(&self, proof: &Proof, purpose: Purpose, session: &Session) -> bool;

    /// 受信宿主批准的单代期限，仍受原登录的绝对截止限制。
    fn lifetime(&self) -> Duration;
}

#[derive(Clone, Copy)]
pub(super) enum Issuer {
    Password,
    Sms,
}

impl Issuer {
    pub(super) fn intent(self) -> Intent {
        match self {
            Self::Password => Intent::LoginWithPassword,
            Self::Sms => Intent::LoginWithSms,
        }
    }
}

pub(super) struct Request<'a, A> {
    auth: &'a BoundAuthentication<A>,
    issuer: Issuer,
    proof: Proof,
    purpose: Purpose,
}

struct Issued {
    identity: Identity,
    revision: Uuid,
    family: Uuid,
    generation: Uuid,
    end: SystemTime,
    active_until: Option<SystemTime>,
    attempt_end: SystemTime,
}

impl Issued {
    fn validate(&self, purpose: Purpose, original: Option<Session>, now: SystemTime) -> Result<()> {
        if self.end <= now || (purpose == Purpose::Adopt && self.attempt_end <= now) {
            return Err(Error::Forbidden);
        }
        if purpose == Purpose::Adopt && original.is_none() && self.active_until.is_none() {
            return Ok(());
        }
        let original = original.ok_or(Error::Forbidden)?;
        let until = self.active_until.ok_or(Error::Forbidden)?;
        if self.identity != original.identity || self.family != original.family {
            return Err(Error::Forbidden);
        }
        if purpose == Purpose::Logout {
            return Ok(());
        }
        if purpose == Purpose::Adopt
            || self.generation != original.generation
            || until != original.expires_at
            || until <= now
        {
            return Err(Error::Forbidden);
        }
        Ok(())
    }
}

impl<'a, A: SessionAuthority> Request<'a, A> {
    pub(super) fn verify(
        auth: &'a BoundAuthentication<A>,
        issuer: Issuer,
        request: A::Request,
        purpose: Purpose,
    ) -> Result<Self> {
        let proof = auth
            .authority
            .verify_session(request, purpose)
            .map_err(|_| Error::Forbidden)?;
        if [
            proof.attempt,
            proof.action,
            proof.device,
            proof.proof_revision,
        ]
        .iter()
        .any(Uuid::is_nil)
            || (purpose == Purpose::Adopt) != proof.original.is_none()
        {
            return Err(Error::Forbidden);
        }
        let verified = Self {
            auth,
            issuer,
            proof,
            purpose,
        };
        verified.source()?;
        Ok(verified)
    }

    fn source(&self) -> Result<()> {
        self.auth
            .validate_source(self.issuer.intent(), &self.proof.source)
            .map_err(|_| Error::Forbidden)
    }

    fn current(&self, issued: &Issued) -> Result<()> {
        if !self.auth.authority.current_session(
            &self.proof,
            self.purpose,
            issued.identity,
            issued.revision,
        ) {
            return Err(Error::Forbidden);
        }
        self.source()
    }

    pub(super) async fn execute(
        self,
        tx: Transaction<'_>,
        deadline: &mut super::capacity::Deadline,
    ) -> Result<Option<Session>> {
        let p = &self.proof;
        let (table, sql) = match self.issuer {
            Issuer::Password => {
                // 与受理次序一致。另一尝试已替代时，旧结果不能再接管。
                if self.purpose == Purpose::Adopt {
                    tx.query_opt(
                        "SELECT 1 FROM password_device WHERE device=$1 AND latest=$2 FOR SHARE",
                        &[&p.device, &p.attempt],
                    )
                    .await?
                    .ok_or(Error::Forbidden)?;
                }
                (
                    "password_session",
                    include_str!("password_login/session.sql"),
                )
            }
            Issuer::Sms => ("login_session", include_str!("sms/session.sql")),
        };
        let lock = if self.purpose == Purpose::Validate {
            " FOR SHARE OF s"
        } else {
            " FOR UPDATE OF s"
        };
        let row = tx
            .query_opt(
                &format!("{sql}{lock}"),
                &[&p.attempt, &p.action, &p.device, &p.proof_revision],
            )
            .await?
            .ok_or(Error::Forbidden)?;
        let issued = Issued {
            identity: Identity {
                scope: self.auth.approval.scope,
                subject: row.try_get(0)?,
            },
            revision: row.try_get(1)?,
            family: row.try_get(2)?,
            generation: row.try_get(3)?,
            end: row.try_get(4)?,
            active_until: row.try_get(5)?,
            attempt_end: row.try_get(6)?,
        };
        self.current(&issued)?;
        let now = SystemTime::now();
        issued.validate(self.purpose, p.original, now)?;
        let result = match self.purpose {
            Purpose::Validate => p.original,
            Purpose::Logout => {
                let sql = format!(
                    "UPDATE {table} SET revoked=true WHERE attempt=$1 AND family=$2 AND NOT revoked"
                );
                if tx.execute(&sql, &[&p.attempt, &issued.family]).await? != 1 {
                    return Err(Error::Forbidden);
                }
                None
            }
            Purpose::Adopt | Purpose::Renew => {
                let lifetime = self.auth.authority.lifetime();
                if lifetime.is_zero() {
                    return Err(Error::Forbidden);
                }
                let until = now
                    .checked_add(lifetime)
                    .ok_or(Error::Forbidden)?
                    .min(issued.end);
                let generation = if self.purpose == Purpose::Renew {
                    Uuid::new_v4()
                } else {
                    issued.generation
                };
                let sql = format!(
                    "UPDATE {table} SET active_until=$1, generation=$2
                    WHERE attempt=$3 AND generation=$4 AND NOT revoked AND $1>clock_timestamp()
                    AND (active_until IS NULL OR active_until>clock_timestamp())
                    RETURNING active_until"
                );
                let updated = tx
                    .query_opt(&sql, &[&until, &generation, &p.attempt, &issued.generation])
                    .await?
                    .ok_or(Error::Forbidden)?;
                Some(Session {
                    identity: issued.identity,
                    family: issued.family,
                    generation,
                    expires_at: updated.try_get(0)?,
                })
            }
        };
        self.current(&issued)?;
        let now = SystemTime::now();
        issued.validate(self.purpose, p.original, now)?;
        if result.is_some_and(|session| session.expires_at <= now) {
            return Err(Error::Forbidden);
        }
        if self.purpose == Purpose::Validate {
            tx.commit().await?;
        } else {
            deadline.dispatch()?;
            tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        }
        if let Some(session) = result {
            self.current(&issued)?;
            if !self.auth.authority.deliver(p, self.purpose, &session) {
                return Err(Error::Forbidden);
            }
            self.source()?;
            let now = SystemTime::now();
            if session.expires_at <= now
                || (self.purpose == Purpose::Adopt && issued.attempt_end <= now)
            {
                return Err(Error::Forbidden);
            }
        }
        Ok(result)
    }
}

#[test]
fn adoption_requires_a_live_attempt_but_renewal_uses_the_session_deadline() {
    use crate::security::authentication::Scope;
    let now = SystemTime::now();
    let mut issued = Issued {
        identity: Identity {
            scope: Scope {
                application: Uuid::new_v4(),
                domain: Uuid::new_v4(),
                environment: Uuid::new_v4(),
            },
            subject: Uuid::new_v4(),
        },
        revision: Uuid::new_v4(),
        family: Uuid::new_v4(),
        generation: Uuid::new_v4(),
        end: now + Duration::from_secs(60),
        active_until: None,
        attempt_end: now,
    };
    assert!(issued.validate(Purpose::Adopt, None, now).is_err());
    let original = Session {
        identity: issued.identity,
        family: issued.family,
        generation: issued.generation,
        expires_at: issued.end,
    };
    issued.active_until = Some(original.expires_at);
    assert!(issued.validate(Purpose::Renew, Some(original), now).is_ok());
    issued.generation = Uuid::new_v4();
    assert!(
        issued
            .validate(Purpose::Renew, Some(original), now)
            .is_err()
    );
    assert!(
        issued
            .validate(Purpose::Logout, Some(original), now)
            .is_ok()
    );
    issued.family = Uuid::new_v4();
    assert!(
        issued
            .validate(Purpose::Logout, Some(original), now)
            .is_err()
    );
}
