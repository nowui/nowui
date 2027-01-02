//! 受信宿主专用。每个绑定使用宿主独占的本地私有目录，禁止外部写者和路径替换。
//! 仅支持本地原子硬链接、目录同步和文件锁，调用者不能指定对象路径。
mod batch;
pub use super::commit::CommitPermit;
pub use batch::{BatchAuthority, Change, ChangeKind, ItemState, ReferenceBatch, Remaining};
mod catalog;
mod local;
mod store;
use super::{
    Error, MAX_REQUEST_BYTES, Result,
    capacity::{self, Deadline},
};
pub use local::Local;
use sha2::{Digest, Sha256};
use std::sync::Arc;
pub use store::{FileHandle, Reference, State, Store};
use tokio::time::Instant;
use uuid::Uuid;

pub type Hash = [u8; 32];

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Version {
    pub file: Uuid,
    pub binding: Uuid,
    pub version: Uuid,
    pub length: u64,
    pub digest: Hash,
}

pub struct Upload {
    pub source: Version,
    pub id: Uuid,
    pub part_bytes: usize,
    pub digests: Vec<Hash>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Part(usize),
    Complete,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Block {
    pub start: u64,
    pub end: u64,
    pub digest: Hash,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Download,
    Preview,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Status {
    NotReserved,
    Unknown,
    Verified,
}

#[derive(Clone, Copy)]
pub enum Action {
    Register(std::time::SystemTime),
    Metadata,
    InspectReference(Reference),
    Confirm,
    Attach(Reference),
    Detach(Reference),
    Retire,
    Reclaim,
    InspectRemoval,
    ConfirmRemoval,
    Upload(Step),
    Inspect(Step),
    Read(Purpose, Option<Block>),
}

impl Action {
    fn budget(self) -> &'static crate::BatchExecutor {
        let pool = capacity::process();
        match self {
            Self::Inspect(_)
            | Self::InspectReference(_)
            | Self::Metadata
            | Self::InspectRemoval => &pool.recovery,
            Self::Reclaim | Self::ConfirmRemoval => &pool.background,
            Self::Register(_)
            | Self::Upload(_)
            | Self::Confirm
            | Self::Read(..)
            | Self::Attach(_)
            | Self::Detach(_)
            | Self::Retire => &pool.online,
        }
    }
}

/// 必须独立核实当前受信安装、主体、整份原上传合同及本次具体用途。不得阻塞。
pub trait Authority: Send + Sync + 'static {
    type Proof: Send + Sync + 'static;
    fn allows(&self, scope: Uuid, proof: &Self::Proof, upload: &Upload, action: Action) -> bool;
}

impl Upload {
    fn validate(&self) -> Result<()> {
        let v = self.source;
        if [v.binding, v.version, v.file, self.id]
            .iter()
            .any(Uuid::is_nil)
            || !(1..=MAX_REQUEST_BYTES).contains(&self.part_bytes)
            || self.digests.len() > 4096
            || v.length.div_ceil(self.part_bytes as u64) != self.digests.len() as u64
            || (v.length == 0 && v.digest != hash(&[]))
        {
            return Err(Error::Input);
        }
        Ok(())
    }

    fn part(&self, n: usize) -> Result<(usize, Hash)> {
        let digest = *self.digests.get(n).ok_or(Error::Input)?;
        Ok((
            (self.source.length as usize - n * self.part_bytes).min(self.part_bytes),
            digest,
        ))
    }

    fn block(&self, range: Option<Block>) -> Result<(u64, usize, Hash)> {
        let v = self.source;
        let (start, len, digest) = match range {
            Some(b) if b.start <= b.end && b.end < v.length => {
                (b.start, b.end - b.start + 1, b.digest)
            }
            Some(_) => return Err(Error::Input),
            None => (0, v.length, v.digest),
        };
        if len > MAX_REQUEST_BYTES as u64 {
            return Err(Error::Limit);
        }
        Ok((start, len as usize, digest))
    }

    fn fingerprint(&self, scope: Uuid) -> Result<String> {
        let v = self.source;
        nowui_ir::digest(&(
            scope.as_bytes(),
            v.file.as_bytes(),
            v.binding.as_bytes(),
            v.version.as_bytes(),
            v.length,
            v.digest,
            self.id.as_bytes(),
            self.part_bytes,
            &self.digests,
        ))
        .map_err(|_| Error::Plan)
    }
}

fn hash(bytes: &[u8]) -> Hash {
    Sha256::digest(bytes).into()
}

struct Guard<A: Authority> {
    authority: Arc<A>,
    proof: A::Proof,
    upload: Arc<Upload>,
    action: Action,
    scope: Uuid,
    permit: std::sync::OnceLock<crate::batch::Reservation<'static>>,
    stop: Instant,
}

impl<A: Authority> Guard<A> {
    // 数据库阶段、磁盘阶段和交付共用一次额度。取消后阻塞任务仍持有同一 Guard。
    fn admit(&self) -> Result<()> {
        self.check()?;
        if self.permit.get().is_some() {
            return Ok(());
        }
        let bytes = match self.action {
            Action::Read(_, range) => self.upload.block(range)?.1,
            Action::Upload(Step::Part(n)) | Action::Inspect(Step::Part(n)) => {
                self.upload.part(n)?.0
            }
            Action::Upload(Step::Complete) | Action::Inspect(Step::Complete) | Action::Confirm => {
                self.upload
                    .part_bytes
                    .min(self.upload.source.length as usize)
            }
            _ => 0,
        };
        let permit = capacity::admit(self.action.budget(), bytes)?;
        self.permit.set(permit).map_err(|_| Error::Busy)
    }
    fn check(&self) -> Result<()> {
        if !self
            .authority
            .allows(self.scope, &self.proof, &self.upload, self.action)
        {
            return Err(Error::Forbidden);
        }
        if Instant::now() >= self.stop {
            return Err(Error::Busy);
        }
        Ok(())
    }
}

impl Local {
    /// 受信适配器只执行单步。已占用的动作只能独立核对。
    async fn io<A: Authority, T: Send + 'static>(
        &self,
        guard: Arc<Guard<A>>,
        work: impl FnOnce(&local::Object, &Guard<A>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        guard.upload.validate()?;
        if self.binding != guard.upload.source.binding || self.scope != guard.scope {
            return Err(Error::Protection);
        }
        guard.admit()?;
        let local = self.clone();
        let check = guard.clone();
        let result = tokio::task::spawn_blocking(move || {
            check.check()?;
            let object = local.object(&check.upload)?;
            let _lock = match check.action {
                Action::Upload(_) => object.pin(true)?,
                Action::Read(..) | Action::Inspect(_) | Action::Confirm => object.pin(false)?,
                _ => None,
            };
            work(&object, &check)
        })
        .await
        .map_err(|_| Error::CommitUnknown)??;
        guard.check()?;
        Ok(result)
    }
}

struct Transfer<A: Authority> {
    local: Local,
    authority: Arc<A>,
    upload: Arc<Upload>,
}

impl<A: Authority> Transfer<A> {
    pub fn bind(local: Local, authority: Arc<A>, upload: Upload) -> Result<Self> {
        upload.validate()?;
        if upload.source.binding != local.binding {
            return Err(Error::Protection);
        }
        Ok(Self {
            local,
            authority,
            upload: Arc::new(upload),
        })
    }

    fn guard(&self, proof: A::Proof, action: Action, stop: Instant) -> Arc<Guard<A>> {
        Arc::new(Guard {
            proof,
            action,
            scope: self.local.scope,
            permit: Default::default(),
            authority: self.authority.clone(),
            upload: self.upload.clone(),
            stop: stop.min(Instant::now() + capacity::WORK_LIMIT),
        })
    }

    async fn send_step(&self, g: Arc<Guard<A>>, body: Option<Vec<u8>>) -> Result<()> {
        let Action::Upload(step) = g.action else {
            return Err(Error::Plan);
        };
        match (step, body.as_deref()) {
            (Step::Part(n), Some(data)) => {
                let (len, digest) = self.upload.part(n)?;
                if len != data.len() || hash(data) != digest {
                    return Err(Error::Input);
                }
            }
            (Step::Complete, None) => {}
            _ => return Err(Error::Input),
        }
        self.local.io(g, move |o, g| o.send(g, step, body)).await
    }
    async fn inspect_step(&self, g: Arc<Guard<A>>, step: Step) -> Result<Status> {
        self.local.io(g, move |o, g| o.inspect(g, step)).await
    }
    async fn read_block(&self, g: Arc<Guard<A>>, range: Option<Block>) -> Result<Vec<u8>> {
        let block = self.upload.block(range)?;
        self.local.io(g, move |o, g| o.read(g, block)).await
    }
}
#[cfg(test)]
mod tests;
