use super::*;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

#[derive(Clone)]
pub struct Local {
    pub(super) scope: Uuid,
    pub(super) binding: Uuid,
    root: PathBuf,
    pub(super) identity: (u64, u64),
}

fn disk(_: io::Error) -> Error {
    Error::Protection
}

fn identity(path: &Path) -> Result<(u64, u64)> {
    let meta = path.symlink_metadata().map_err(disk)?;
    if !meta.is_dir() || meta.mode() & 0o077 != 0 {
        return Err(Error::Protection);
    }
    Ok((meta.dev(), meta.ino()))
}

impl Local {
    /// 仅启动时绑定宿主独占、已建好的私有目录。持久化绑定须同时固定目录身份。
    pub fn bind(root: &Path, scope: Uuid, binding: Uuid) -> Result<Self> {
        if scope.is_nil() || binding.is_nil() || root.canonicalize().map_err(disk)? != root {
            return Err(Error::Plan);
        }
        Ok(Self {
            scope,
            binding,
            root: root.to_owned(),
            identity: identity(root)?,
        })
    }

    pub(super) fn object(&self, upload: &Upload) -> Result<Object> {
        if identity(&self.root)? != self.identity {
            return Err(Error::Protection);
        }
        let name = |id: Uuid| {
            self.root
                .join(format!("{}-{}-{id}", self.scope, self.binding))
        };
        Ok(Object {
            base: name(upload.source.version),
            upload: name(upload.id).with_extension("upload"),
            manifest: upload.fingerprint(self.scope)?,
        })
    }
}

pub(super) struct Object {
    base: PathBuf,
    upload: PathBuf,
    manifest: String,
}

fn open(path: &Path) -> Result<Option<File>> {
    match path.symlink_metadata() {
        Ok(m) if m.is_file() && m.mode() & 0o277 == 0 => File::open(path).map(Some).map_err(disk),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(Error::Protection),
    }
}

fn eof(file: &mut File) -> Result<()> {
    if file.read(&mut [0]).map_err(disk)? != 0 {
        return Err(Error::Protection);
    }
    Ok(())
}

struct Staged(PathBuf);
impl Drop for Staged {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn sync_parent(path: &Path) -> Result<()> {
    File::open(path.parent().ok_or(Error::Plan)?)
        .and_then(|d| d.sync_all())
        .map_err(|_| Error::CommitUnknown)
}

/// 同目录创建临时文件，完整落盘后只可发布到不存在的路径。
fn publish(
    path: &Path,
    write: impl FnOnce(&mut File) -> Result<()>,
    check: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let temp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)
        .map_err(disk)?;
    let staged = Staged(temp);
    write(&mut file)?;
    file.set_permissions(fs::Permissions::from_mode(0o400))
        .map_err(disk)?;
    file.sync_all().map_err(disk)?;
    // 目录项可见到目录同步之间仍在发布。锁随同一 inode 的硬链接生效。
    file.try_lock().map_err(|_| Error::Protection)?;
    check()?;
    fs::hard_link(&staged.0, path).map_err(|e| {
        if e.kind() == io::ErrorKind::AlreadyExists {
            Error::Conflict
        } else {
            disk(e)
        }
    })?;
    drop(staged);
    let result = sync_parent(path);
    drop(file);
    result
}

impl Object {
    pub(super) fn path(&self, step: Step, attempt: bool) -> PathBuf {
        let suffix = if attempt { "attempt" } else { "bytes" };
        match step {
            Step::Part(n) => self.base.with_extension(format!("{n}.{suffix}")),
            Step::Complete => self.base.with_extension(suffix),
        }
    }

    fn matches(&self, path: &Path) -> Result<bool> {
        let Some(mut f) = open(path)? else {
            return Ok(false);
        };
        let mut bytes = [0; 64];
        f.read_exact(&mut bytes).map_err(disk)?;
        eof(&mut f)?;
        if bytes != self.manifest.as_bytes() {
            return Err(Error::Protection);
        }
        Ok(true)
    }

    fn bound(&self, reserve: bool) -> Result<bool> {
        for path in [&self.upload, &self.base] {
            if !self.matches(path)? {
                if !reserve {
                    return Ok(false);
                }
                let result = publish(
                    path,
                    |f| f.write_all(self.manifest.as_bytes()).map_err(disk),
                    || Ok(()),
                );
                if result != Err(Error::Conflict) {
                    result?;
                }
                if !self.matches(path)? {
                    return Err(Error::Protection);
                }
            }
        }
        Ok(true)
    }

    fn copy<A: Authority>(&self, g: &Guard<A>, mut output: impl Write) -> Result<()> {
        let mut digest = Sha256::new();
        for (n, expected) in g.upload.digests.iter().enumerate() {
            g.check()?;
            let step = Step::Part(n);
            if !self.matches(&self.path(step, true))? {
                return Err(Error::Conflict);
            }
            let mut f = open(&self.path(step, false))?.ok_or(Error::Conflict)?;
            let mut bytes = vec![0; g.upload.part(n)?.0];
            f.read_exact(&mut bytes).map_err(disk)?;
            eof(&mut f)?;
            if hash(&bytes) != *expected {
                return Err(Error::Protection);
            }
            digest.update(&bytes);
            output.write_all(&bytes).map_err(disk)?;
        }
        if Hash::from(digest.finalize()) != g.upload.source.digest {
            return Err(Error::Protection);
        }
        Ok(())
    }

    pub(super) fn send<A: Authority>(
        &self,
        g: &Guard<A>,
        step: Step,
        body: Option<Vec<u8>>,
    ) -> Result<()> {
        self.bound(true)?;
        // 先验齐分片再占完成位，避免乱序到达永久占用完成动作。
        if step == Step::Complete {
            for n in 0..g.upload.digests.len() {
                g.check()?;
                if open(&self.path(Step::Part(n), false))?.is_none() {
                    return Err(Error::Conflict);
                }
            }
        }
        publish(
            &self.path(step, true),
            |f| f.write_all(self.manifest.as_bytes()).map_err(disk),
            || g.check(),
        )?;
        publish(
            &self.path(step, false),
            |f| match body {
                Some(bytes) => f.write_all(&bytes).map_err(disk),
                None => self.copy(g, f),
            },
            || g.check(),
        )
    }

    pub(super) fn inspect<A: Authority>(&self, g: &Guard<A>, step: Step) -> Result<Status> {
        if !self.bound(false)? || !self.matches(&self.path(step, true))? {
            return Ok(Status::NotReserved);
        }
        let Some(mut f) = open(&self.path(step, false))? else {
            return Ok(Status::Unknown);
        };
        match f.try_lock_shared() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => return Ok(Status::Unknown),
            Err(fs::TryLockError::Error(_)) => return Err(Error::Protection),
        }
        let (length, digest) = match step {
            Step::Part(n) => g.upload.part(n)?,
            Step::Complete => (g.upload.source.length as usize, g.upload.source.digest),
        };
        let mut remaining = length;
        let mut bytes = vec![0; g.upload.part_bytes.min(length)];
        let mut actual = Sha256::new();
        while remaining > 0 {
            g.check()?;
            let take = remaining.min(bytes.len());
            f.read_exact(&mut bytes[..take]).map_err(disk)?;
            actual.update(&bytes[..take]);
            remaining -= take;
        }
        eof(&mut f)?;
        if Hash::from(actual.finalize()) != digest {
            return Err(Error::Protection);
        }
        // 写进程可能在硬链接已可见时中断。核对方自己建立目录持久边界。
        g.check()?;
        if sync_parent(&self.base).is_err() {
            return Ok(Status::Unknown);
        }
        Ok(Status::Verified)
    }

    pub(super) fn read<A: Authority>(
        &self,
        g: &Guard<A>,
        (start, len, digest): (u64, usize, Hash),
    ) -> Result<Vec<u8>> {
        if !self.bound(false)? || !self.matches(&self.path(Step::Complete, true))? {
            return Err(Error::Protection);
        }
        let mut f = open(&self.path(Step::Complete, false))?.ok_or(Error::Conflict)?;
        if f.metadata().map_err(disk)?.len() != g.upload.source.length {
            return Err(Error::Protection);
        }
        f.seek(SeekFrom::Start(start)).map_err(disk)?;
        let mut bytes = vec![0; len];
        f.read_exact(&mut bytes).map_err(disk)?;
        if start + len as u64 == g.upload.source.length {
            eof(&mut f)?;
        }
        if hash(&bytes) != digest {
            return Err(Error::Protection);
        }
        Ok(bytes)
    }
}

impl Object {
    // 独立的稳定占位文件永不复用。已开始的磁盘工作持锁直到阻塞任务实际退出。
    pub(super) fn pin(&self, reserve: bool) -> Result<Option<File>> {
        if !self.bound(reserve)? {
            return Ok(None);
        }
        let lock = open(&self.base)?.ok_or(Error::Protection)?;
        lock.try_lock_shared().map_err(|_| Error::Busy)?;
        if self.matches(&self.base.with_extension("removed"))? {
            return Err(Error::Conflict);
        }
        Ok(Some(lock))
    }

    pub(super) fn exclusive(&self) -> Result<File> {
        self.bound(true)?;
        let lock = open(&self.base)?.ok_or(Error::Protection)?;
        lock.try_lock().map_err(|_| Error::Busy)?;
        if self.matches(&self.base.with_extension("removed"))? {
            return Err(Error::Conflict);
        }
        Ok(lock)
    }

    pub(super) fn reclaim<A: Authority>(
        &self,
        g: &Guard<A>,
        exclusive: Option<File>,
    ) -> Result<Status> {
        let marker = self.base.with_extension("removed");
        let inspect = exclusive.is_none();
        let _lock = if let Some(lock) = exclusive {
            lock
        } else {
            if !self.matches(&marker)? {
                return Ok(Status::Unknown);
            }
            let lock = open(&self.base)?.ok_or(Error::Protection)?;
            lock.try_lock_shared().map_err(|_| Error::Busy)?;
            lock
        };
        if !self.bound(false)? {
            return Err(Error::Protection);
        }
        if !inspect {
            publish(
                &marker,
                |f| f.write_all(self.manifest.as_bytes()).map_err(disk),
                || g.check(),
            )?;
        }
        for step in (0..g.upload.digests.len())
            .map(Step::Part)
            .chain([Step::Complete])
        {
            g.check()?;
            let path = self.path(step, false);
            if open(&path)?.is_some() {
                if inspect {
                    return Ok(Status::Unknown);
                }
                if !self.matches(&self.path(step, true))? {
                    return Err(Error::Protection);
                }
                fs::remove_file(path).map_err(|_| Error::CommitUnknown)?;
            }
        }
        sync_parent(&self.base)?;
        Ok(Status::Verified)
    }
}
