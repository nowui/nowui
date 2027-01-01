//! 受信宿主专用。每个绑定使用宿主独占的本地私有目录，禁止外部写者和路径替换。
//! 仅支持本地原子硬链接、目录同步和文件锁，调用者不能指定对象路径。
mod local;
use super::{
    Error, MAX_REQUEST_BYTES, Result,
    capacity::{self, Deadline},
};
pub use local::Local;
use sha2::{Digest, Sha256};
use std::sync::Arc;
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
    Upload(Step),
    Inspect(Step),
    Read(Purpose, Option<Block>),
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
    stop: Instant,
}

impl<A: Authority> Guard<A> {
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
        bytes: usize,
        work: impl FnOnce(&local::Object, &Guard<A>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        guard.upload.validate()?;
        if self.binding != guard.upload.source.binding || self.scope != guard.scope {
            return Err(Error::Protection);
        }
        guard.check()?;
        let local = self.clone();
        let permit = capacity::admit(&capacity::process().online, bytes)?;
        let check = guard.clone();
        let result = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            check.check()?;
            let object = local.object(&check.upload)?;
            work(&object, &check)
        })
        .await
        .map_err(|_| Error::CommitUnknown)??;
        guard.check()?;
        Ok(result)
    }
}

pub struct Transfer<A: Authority> {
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
            authority: self.authority.clone(),
            upload: self.upload.clone(),
            stop: stop.min(Instant::now() + capacity::WORK_LIMIT),
        })
    }

    pub async fn send(
        &self,
        proof: A::Proof,
        step: Step,
        body: Option<Vec<u8>>,
        stop: Instant,
    ) -> Result<()> {
        let bytes = match (step, body.as_deref()) {
            (Step::Part(n), Some(data)) => {
                let (len, digest) = self.upload.part(n)?;
                if len != data.len() || hash(data) != digest {
                    return Err(Error::Input);
                }
                len
            }
            (Step::Complete, None) => self
                .upload
                .part_bytes
                .min(self.upload.source.length as usize),
            _ => return Err(Error::Input),
        };
        let g = self.guard(proof, Action::Upload(step), stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            deadline.dispatch()?;
            self.local
                .io(g, bytes, move |obj, g| obj.send(g, step, body))
                .await
        })
        .await
    }

    pub async fn inspect(&self, proof: A::Proof, step: Step, stop: Instant) -> Result<Status> {
        let bytes = match step {
            Step::Part(n) => self.upload.part(n)?.0,
            Step::Complete => self
                .upload
                .part_bytes
                .min(self.upload.source.length as usize),
        };
        let g = self.guard(proof, Action::Inspect(step), stop);
        Deadline::run_until(Some(g.stop), async |_| {
            self.local
                .io(g, bytes, move |obj, g| obj.inspect(g, step))
                .await
        })
        .await
    }

    pub async fn read(
        &self,
        proof: A::Proof,
        purpose: Purpose,
        range: Option<Block>,
        stop: Instant,
    ) -> Result<Vec<u8>> {
        let block = self.upload.block(range)?;
        let g = self.guard(proof, Action::Read(purpose, range), stop);
        Deadline::run_until(Some(g.stop), async |_| {
            self.local
                .io(g, block.1, move |obj, g| obj.read(g, block))
                .await
        })
        .await
    }
}

#[cfg(test)]
mod tests;
