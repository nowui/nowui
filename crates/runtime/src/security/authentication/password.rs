//! 可信宿主的口令计算。调用前须已受理尝试并释放数据库连接。
//! 本模块不保存原文，不授予会话。最终裁决时仍须核实原凭据与尝试。
use super::{Error, Result, Scope};
use argon2::{Algorithm, Argon2, Block, Params, Version};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use uuid::Uuid;
use zeroize::Zeroizing;

mod budget;
pub use budget::{Counts, Usage};
use budget::{Job, Meter};

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Cost {
    pub memory_kib: u32,
    pub passes: u32,
}

impl Cost {
    fn params(self) -> Result<Params> {
        if !(19 * 1024..=256 * 1024).contains(&self.memory_kib)
            || !self.memory_kib.is_multiple_of(4)
            || !(2..=10).contains(&self.passes)
        {
            return Err(Error::InvalidInput);
        }
        Params::new(self.memory_kib, self.passes, 1, Some(32)).map_err(|_| Error::InvalidInput)
    }
}

/// 相同环境和认证域的所有在线请求共用一个额度。不向后台任务提供此入口。
pub struct Passwords {
    current: Cost,
    previous: Option<Cost>,
    deadline: Duration,
    slots: Arc<Semaphore>,
    meter: Arc<Meter>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Identity {
    pub scope: Scope,
    pub subject: Uuid,
}

impl Identity {
    fn valid(self) -> bool {
        let s = self.scope;
        [s.environment, s.application, s.domain, self.subject]
            .into_iter()
            .all(|id| !id.is_nil())
    }
}

/// 仅在受信进程内持有。每次改密、重置、停用都须使原 revision 失效。
pub struct Credential {
    identity: Identity,
    revision: Uuid,
    material: Option<Arc<Material>>,
}

struct Material {
    cost: Cost,
    salt: [u8; 16],
    tag: Zeroizing<[u8; 32]>,
}

/// 只记录本次验证的依据。不能用它直接交付登录成功。
pub struct Verified {
    identity: Identity,
    revision: Uuid,
    original: Arc<Material>,
    upgrade: Option<Arc<Material>>,
}

impl Credential {
    // 只为已受理的验证任务保留原修订。计算期间宿主可以改密或停用。
    pub(super) fn snapshot(&self) -> Self {
        Self {
            identity: self.identity,
            revision: self.revision,
            material: self.material.clone(),
        }
    }

    pub(super) fn active_identity(&self) -> Option<Identity> {
        self.material.as_ref().map(|_| self.identity)
    }

    pub fn revision(&self) -> Uuid {
        self.revision
    }

    pub fn disable(&mut self) {
        self.material = None;
        self.revision = Uuid::new_v4();
    }

    /// 在宿主的最终裁决临界区使用。技术升级不改变改密修订，也不能覆盖更新的材料。
    pub fn confirm(&mut self, proof: Verified) -> Result<()> {
        if self.identity != proof.identity
            || self.revision != proof.revision
            || !self
                .material
                .as_ref()
                .is_some_and(|m| Arc::ptr_eq(m, &proof.original))
        {
            return Err(Error::Rejected);
        }
        if let Some(new) = proof.upgrade {
            self.material = Some(new);
        }
        Ok(())
    }
}

impl Passwords {
    /// 最多接纳当前和一个明确的旧参数组合。并发按最大工作区和并行任务数取小值。
    pub fn new(
        current: Cost,
        previous: Option<Cost>,
        concurrency: u16,
        memory_kib: u32,
        deadline: Duration,
    ) -> Result<Self> {
        current.params()?;
        if let Some(old) = previous {
            old.params()?;
            if old == current || old.memory_kib > current.memory_kib || old.passes > current.passes
            {
                return Err(Error::InvalidInput);
            }
        }
        let slots = u32::from(concurrency).min(memory_kib / current.memory_kib);
        if slots == 0 || deadline.is_zero() || deadline > Duration::from_secs(60) {
            return Err(Error::InvalidInput);
        }
        Ok(Self {
            current,
            previous,
            deadline,
            slots: Arc::new(Semaphore::new(slots as usize)),
            meter: Arc::default(),
        })
    }

    pub fn usage(&self) -> Usage {
        self.meter.snapshot()
    }

    /// 创建和改密使用独立随机盐。宿主在核准提交后替换旧凭据。
    pub async fn create(&self, identity: Identity, input: Vec<u8>) -> Result<Credential> {
        let input = secret(input)?;
        if !identity.valid() {
            return Err(Error::Rejected);
        }
        let cost = self.current;
        self.work(move |meter| {
            let material = material(meter, Job::Create, &input, cost, salt()?)?;
            Ok(Credential {
                identity,
                revision: Uuid::new_v4(),
                material: Some(material),
            })
        })
        .await
    }

    /// 原凭据修订取自本次受理。同一政策内，缺失、停用及错误输入执行同一组参数。
    pub async fn verify(
        &self,
        scope: Scope,
        stored: Option<(&Credential, Uuid)>,
        input: Vec<u8>,
    ) -> Result<Verified> {
        let input = secret(input)?;
        let current = self.current;
        let previous = self.previous;
        let original = stored.and_then(|(credential, expected)| {
            let m = credential.material.as_ref()?;
            (credential.revision == expected
                && credential.identity.scope == scope
                && (m.cost == current || Some(m.cost) == previous))
                .then(|| (credential.identity, expected, m.clone()))
        });
        self.work(move |meter| {
            // 每次按受信配置运行。记录中的参数只能匹配配置，不能指挥分配。
            let record = original.as_ref().map(|(_, _, m)| m);
            let old = record.is_some_and(|m| m.cost != current);
            let s = salt()?;
            let mut matched = false;
            if let Some(cost) = previous {
                let check = material(
                    meter,
                    Job::Verify,
                    &input,
                    cost,
                    record.filter(|_| old).map_or(s, |m| m.salt),
                )?;
                matched = same(&check, record.filter(|_| old));
            }
            let check = material(
                meter,
                if matched { Job::Upgrade } else { Job::Verify },
                &input,
                current,
                record.filter(|_| !old).map_or(s, |m| m.salt),
            )?;
            matched |= same(&check, record.filter(|_| !old));
            let (identity, revision, original) =
                original.filter(|_| matched).ok_or(Error::Rejected)?;
            Ok(Verified {
                identity,
                revision,
                original,
                upgrade: old.then_some(check),
            })
        })
        .await
    }
}

fn same(check: &Material, record: Option<&Arc<Material>>) -> bool {
    let tag = record.map_or(&[0; 32], |m| &*m.tag);
    openssl::memcmp::eq(check.tag.as_slice(), tag) & record.is_some()
}

fn secret(input: Vec<u8>) -> Result<Zeroizing<Vec<u8>>> {
    let input = Zeroizing::new(input);
    if input.is_empty() || input.len() > crate::api::MAX_REQUEST_BYTES {
        return Err(Error::InvalidInput);
    }
    Ok(input)
}

fn salt() -> Result<[u8; 16]> {
    let mut value = [0; 16];
    getrandom::fill(&mut value).map_err(|_| Error::Unavailable)?;
    Ok(value)
}

fn material(
    meter: &Meter,
    job: Job,
    input: &[u8],
    cost: Cost,
    salt: [u8; 16],
) -> Result<Arc<Material>> {
    let params = cost.params()?;
    let mut blocks = Zeroizing::new(Vec::new());
    blocks
        .try_reserve_exact(params.block_count())
        .map_err(|_| Error::Unavailable)?;
    let _usage = meter.begin(job, cost);
    blocks.resize(params.block_count(), Block::new());
    let mut tag = Zeroizing::new([0; 32]);
    let engine = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    engine
        .hash_password_into_with_memory(input, &salt, tag.as_mut_slice(), blocks.as_mut_slice())
        .map_err(|_| Error::Unavailable)?;
    drop(blocks);
    Ok(Arc::new(Material { cost, salt, tag }))
}

#[cfg(test)]
mod tests;
