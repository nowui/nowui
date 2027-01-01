use super::{Endpoint, Error, Profile, Role};
use openssl::{
    asn1::Asn1Time,
    pkey::{PKeyRef, Private},
    x509::X509Ref,
};
use std::{
    sync::{Arc, RwLock, RwLockReadGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Api,
    Database,
    Cache,
    Messaging,
    File,
    Realtime,
}

/// 由宿主从可信链路记录取得，不能从对端报文推导。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Scope {
    pub environment: Uuid,
    pub domain: Uuid,
    pub purpose: Purpose,
}

/// 宿主按当前授权提供本端凭据、对端信任根及已核准的对端证书。
pub struct Credentials<'a> {
    /// 来自凭据授权记录，不能由请求的目标范围回填。
    pub scope: Scope,
    pub peer_dns: &'a str,
    pub peer_root: &'a X509Ref,
    pub peer_certificate: &'a X509Ref,
    pub certificate: &'a X509Ref,
    pub key: &'a PKeyRef<Private>,
}

/// 宿主为每个链路方向保留唯一控制权。信任或凭据被撤回时须立即调用 revoke。
pub struct Policy {
    scope: Scope,
    role: Role,
    profile: Profile,
    active: Option<Arc<Lease>>,
}

impl Policy {
    pub fn new(scope: Scope, role: Role, profile: Profile) -> Result<Self, Error> {
        if scope.environment.is_nil() || scope.domain.is_nil() {
            return Err(Error::InvalidPolicy);
        }
        Ok(Self {
            scope,
            role,
            profile,
            active: None,
        })
    }

    /// 先准备替代凭据，准备失败不切换。撤销不依赖替代凭据是否可用。
    pub fn activate(&mut self, credentials: Credentials<'_>) -> Result<Endpoint, Error> {
        if credentials.scope != self.scope {
            return Err(Error::Rejected);
        }
        let endpoint = Endpoint::new(self.role, self.profile, credentials)?;
        self.revoke();
        self.active = Some(Arc::clone(&endpoint.lease));
        Ok(endpoint)
    }

    pub fn revoke(&mut self) {
        if let Some(current) = self.active.take() {
            *current.active.write().unwrap_or_else(|e| e.into_inner()) = false;
        }
    }
}

impl Drop for Policy {
    fn drop(&mut self) {
        self.revoke();
    }
}

pub(super) struct Lease {
    pub scope: Scope,
    active: RwLock<bool>,
    start: i64,
    end: i64,
}

impl Lease {
    pub fn new(credentials: &Credentials<'_>) -> Result<Self, Error> {
        let epoch = Asn1Time::from_unix(0)?;
        let seconds = |time| {
            let delta = epoch.diff(time)?;
            Ok::<_, Error>(i64::from(delta.days) * 86400 + i64::from(delta.secs))
        };
        let mut start = i64::MIN;
        let mut end = i64::MAX;
        for cert in [
            credentials.certificate,
            credentials.peer_root,
            credentials.peer_certificate,
        ] {
            start = start.max(seconds(cert.not_before())?);
            end = end.min(seconds(cert.not_after())?);
        }
        let lease = Self {
            scope: credentials.scope,
            active: RwLock::new(true),
            start,
            end,
        };
        drop(lease.check()?);
        Ok(lease)
    }

    // 只在最后交付结果期间持读锁，不能跨越阻塞 I/O。
    pub fn check(&self) -> Result<RwLockReadGuard<'_, bool>, Error> {
        let active = self.active.read().map_err(|_| Error::Rejected)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::Rejected)?
            .as_secs() as i64;
        if !*active || !(self.start..self.end).contains(&now) {
            return Err(Error::Rejected);
        }
        Ok(active)
    }
}
