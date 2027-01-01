//! 可信宿主的口令计算。调用前须已受理尝试并释放数据库连接。
//! 本模块不保存原文，不授予会话。最终裁决时仍须核实原凭据与尝试。
use super::{Error, Result, Scope};
use argon2::{Algorithm, Argon2, Block, Params, Version};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use uuid::Uuid;
use zeroize::Zeroizing;

mod batch;
pub(crate) mod storage;
pub use batch::BatchCheck;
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
    migration: Option<batch::Migration>,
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

/// 受信宿主在受理时独立固定的版本依据。不能凭此证明已验证口令。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct RecordVersion {
    pub identity: Identity,
    pub revision: Uuid,
    pub generation: Uuid,
    pub purpose_version: u16,
    pub cost: Cost,
}

/// 仅在受信进程内持有。每次改密、重置、停用都须使原 revision 失效。
pub struct Credential {
    identity: Identity,
    revision: Uuid,
    material: Option<Arc<Material>>,
}

// 受信存储须保留用途、完整成本和独立材料代次。此版本固定为口令验证用
// Argon2id v0x13，单通道、16 字节盐、32 字节结果。记录不能选择其他算法。
const PASSWORD_ARGON2ID_V1: u16 = 1;

#[cfg_attr(test, derive(Clone))]
struct Material {
    purpose_version: u16,
    generation: Uuid,
    cost: Cost,
    salt: [u8; 16],
    tag: Zeroizing<[u8; 32]>,
}

impl Material {
    fn new(cost: Cost, salt: [u8; 16], tag: Zeroizing<[u8; 32]>) -> Arc<Self> {
        Arc::new(Self {
            purpose_version: PASSWORD_ARGON2ID_V1,
            generation: Uuid::new_v4(),
            cost,
            salt,
            tag,
        })
    }

    fn supported(&self) -> bool {
        self.purpose_version == PASSWORD_ARGON2ID_V1 && !self.generation.is_nil()
    }

    fn unchanged(&self, original: &Self) -> bool {
        self.supported()
            && self.purpose_version == original.purpose_version
            && self.generation == original.generation
            && self.cost == original.cost
            && self.salt == original.salt
            && openssl::memcmp::eq(self.tag.as_slice(), original.tag.as_slice())
    }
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

    pub(super) fn unchanged(&self, original: &Self) -> bool {
        self.identity == original.identity
            && self.revision == original.revision
            && self
                .material
                .as_ref()
                .zip(original.material.as_ref())
                .is_some_and(|(m, old)| m.unchanged(old))
    }

    pub(super) fn active_identity(&self) -> Option<Identity> {
        self.material_generation().map(|_| self.identity)
    }

    /// 供受信宿主核对原存储行。技术升级只更新此代次，改密修订另计。
    pub fn material_generation(&self) -> Option<Uuid> {
        self.material
            .as_ref()
            .filter(|m| m.supported())
            .map(|m| m.generation)
    }

    pub fn record_version(&self) -> Option<RecordVersion> {
        let material = self.material.as_ref()?;
        Some(RecordVersion {
            identity: self.identity,
            revision: self.revision,
            generation: self.material_generation()?,
            purpose_version: material.purpose_version,
            cost: material.cost,
        })
    }

    pub fn revision(&self) -> Uuid {
        self.revision
    }

    pub fn disable(&mut self) {
        self.material = None;
        self.revision = Uuid::new_v4();
    }

    /// 在宿主的最终裁决临界区使用。技术升级不改变改密修订，也不能覆盖更新的材料。
    /// 跨进程时必须传入锁内重读的当前行，持锁至材料与认证裁决共同提交。
    /// 在调用方的旧快照上确认不能替代该事务。
    pub fn confirm(&mut self, proof: Verified) -> Result<()> {
        if self.identity != proof.identity
            || self.revision != proof.revision
            || !self
                .material
                .as_ref()
                .is_some_and(|m| m.unchanged(&proof.original))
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
            migration: None,
        })
    }

    fn accepts(&self, cost: Cost) -> bool {
        cost == self.current || Some(cost) == self.previous
    }

    pub(crate) fn accepts_record(&self, v: RecordVersion) -> bool {
        v.identity.valid()
            && !v.revision.is_nil()
            && !v.generation.is_nil()
            && v.purpose_version == PASSWORD_ARGON2ID_V1
            && self.accepts(v.cost)
    }

    /// 仅从受信存储装入启用行。expected 源自原受理，stored 与盐及验证值须来自
    /// 同一条权威记录，均不得来自请求。固定长度由存储适配器校验，禁止截断。
    /// 无效材料不能跳过登录路径的占位运算，也不能在最终裁决时作空行处理。
    pub fn load(
        &self,
        expected: RecordVersion,
        stored: RecordVersion,
        salt: [u8; 16],
        verifier: Zeroizing<[u8; 32]>,
    ) -> Result<Credential> {
        if stored != expected {
            return Err(Error::Rejected);
        }
        self.decode(stored, salt, verifier)
    }

    fn decode(
        &self,
        stored: RecordVersion,
        salt: [u8; 16],
        verifier: Zeroizing<[u8; 32]>,
    ) -> Result<Credential> {
        if !self.accepts_record(stored) {
            return Err(Error::Rejected);
        }
        Ok(Credential {
            identity: stored.identity,
            revision: stored.revision,
            material: Some(Arc::new(Material {
                purpose_version: stored.purpose_version,
                generation: stored.generation,
                cost: stored.cost,
                salt,
                tag: verifier,
            })),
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
            let salt = salt()?;
            let tag = derive(meter, Job::Create, &input, cost, salt)?;
            Ok(Credential {
                identity,
                revision: Uuid::new_v4(),
                material: Some(Material::new(cost, salt, tag)),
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
        self.verify_one(scope, stored, secret(input)?, None).await
    }

    async fn verify_one(
        &self,
        scope: Scope,
        stored: Option<(&Credential, Uuid)>,
        input: Zeroizing<Vec<u8>>,
        migration: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<Verified> {
        let current = self.current;
        let previous = self.previous;
        let original = stored.and_then(|(credential, expected)| {
            let m = credential.material.as_ref()?;
            (m.supported()
                && !expected.is_nil()
                && credential.identity.valid()
                && credential.revision == expected
                && credential.identity.scope == scope
                && self.accepts(m.cost))
            .then(|| (credential.identity, expected, m.clone()))
        });
        self.work_with_permit(migration, move |meter| {
            // 每次按受信配置运行。记录中的参数只能匹配配置，不能指挥分配。
            let record = original.as_ref().map(|(_, _, m)| m);
            let old = record.is_some_and(|m| m.cost != current);
            let s = salt()?;
            let mut matched = false;
            if let Some(cost) = previous {
                let check = derive(
                    meter,
                    Job::Verify,
                    &input,
                    cost,
                    record.filter(|_| old).map_or(s, |m| m.salt),
                )?;
                matched = same(&check, record.filter(|_| old));
            }
            let check = derive(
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
                upgrade: old.then(|| Material::new(current, s, check)),
            })
        })
        .await
    }
}

fn same(check: &[u8; 32], record: Option<&Arc<Material>>) -> bool {
    let tag = record.map_or(&[0; 32], |m| &*m.tag);
    openssl::memcmp::eq(check, tag) & record.is_some()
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

fn derive(
    meter: &Meter,
    job: Job,
    input: &[u8],
    cost: Cost,
    salt: [u8; 16],
) -> Result<Zeroizing<[u8; 32]>> {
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
    Ok(tag)
}

#[cfg(test)]
mod tests;
