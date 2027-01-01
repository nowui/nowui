use super::super::Database;
use super::{
    catalog::{Catalog, state},
    *,
};
use std::time::SystemTime;

// 驱动将 TIMESTAMPTZ 截到微秒，不能把保留期静默缩短。
fn validate_retention(until: SystemTime) -> Result<()> {
    let distance = until
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_else(|e| e.duration());
    if !distance.subsec_nanos().is_multiple_of(1000) || distance.as_micros() > i64::MAX as u128 {
        return Err(Error::Input);
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum State {
    Uploading,
    Ready,
    Retiring,
    Removing,
    Removed,
}

/// 附件、处理占用和恢复点分别使用宿主核准的用途及引用身份。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Reference {
    pub logical_file: Uuid,
    pub purpose: Uuid,
    pub id: Uuid,
}

pub struct Store<A: Authority> {
    pub(super) local: Local,
    pub(super) catalog: Arc<Catalog>,
    pub(super) authority: Arc<A>,
}

pub struct FileHandle<A: Authority> {
    transfer: Transfer<A>,
    catalog: Arc<Catalog>,
}

impl<A: Authority> Store<A> {
    /// 仅可信初始化进程调用。每个原绑定固定独立的新空模式和专有目录。
    pub async fn initialize(database: Database, owner: Database, local: &Local) -> Result<String> {
        Catalog::initialize(database, owner, local).await
    }
    pub fn bind(
        database: Database,
        installation: String,
        local: Local,
        authority: Arc<A>,
    ) -> Result<Self> {
        Ok(Self {
            catalog: Arc::new(Catalog::bind(database, installation)?),
            local,
            authority,
        })
    }
    pub fn open(&self, upload: Upload) -> Result<FileHandle<A>> {
        Ok(FileHandle {
            transfer: Transfer::bind(self.local.clone(), self.authority.clone(), upload)?,
            catalog: self.catalog.clone(),
        })
    }
}

impl<A: Authority> FileHandle<A> {
    async fn status(&self, g: &Guard<A>, deadline: &mut Deadline) -> Result<State> {
        let local = &self.transfer.local;
        self.catalog
            .run(local, g, deadline, false, async |tx| {
                state(tx, local, &g.upload, false).await
            })
            .await
    }

    pub async fn metadata(&self, proof: A::Proof, stop: Instant) -> Result<State> {
        let g = self.transfer.guard(proof, Action::Metadata, stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            self.status(&g, deadline).await
        })
        .await
    }

    pub async fn register(
        &self,
        proof: A::Proof,
        retain_until: SystemTime,
        stop: Instant,
    ) -> Result<()> {
        validate_retention(retain_until)?;
        let g = self
            .transfer
            .guard(proof, Action::Register(retain_until), stop);
        let u = &g.upload;
        const REGISTER: &str =
            "INSERT INTO __nowui_file(version,upload,original,manifest,length,retain_until)
            VALUES($1,$2,$3,$4,$5,$6)";
        Deadline::run_until(Some(g.stop), async |deadline| {
            self.catalog
                .run(&self.transfer.local, &g, deadline, true, async |tx| {
                    let manifest = u.fingerprint(g.scope)?;
                    let length = u.source.length as i64;
                    let args: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
                        &u.source.version,
                        &u.id,
                        &u.source.file,
                        &manifest,
                        &length,
                        &retain_until,
                    ];
                    one(tx.execute(REGISTER, args).await?)
                })
                .await
        })
        .await
    }

    pub async fn referenced(&self, proof: A::Proof, r: Reference, stop: Instant) -> Result<bool> {
        let g = self
            .transfer
            .guard(proof, Action::InspectReference(r), stop);
        let local = &self.transfer.local;
        const MATCH: &str = "SELECT FROM __nowui_file_ref
            WHERE version=$1 AND logical_file=$2 AND purpose=$3 AND reference=$4";
        Deadline::run_until(Some(g.stop), async |deadline| {
            self.catalog
                .run(local, &g, deadline, false, async |tx| {
                    state(tx, local, &g.upload, false).await?;
                    let id = &g.upload.source.version;
                    Ok(tx
                        .query_opt(MATCH, &[id, &r.logical_file, &r.purpose, &r.id])
                        .await?
                        .is_some())
                })
                .await
        })
        .await
    }

    /// 完成的磁盘原件必须经独立核验，才可进入可读状态。
    pub async fn confirm(&self, proof: A::Proof, stop: Instant) -> Result<()> {
        let g = self.transfer.guard(proof, Action::Confirm, stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            if self.status(&g, deadline).await? != State::Uploading {
                return Err(Error::Conflict);
            }

            if self
                .transfer
                .local
                .io(g.clone(), |o, g| o.inspect(g, Step::Complete))
                .await?
                != Status::Verified
            {
                return Err(Error::Conflict);
            }
            self.change(&g, deadline).await
        })
        .await
    }

    pub async fn attach(&self, proof: A::Proof, r: Reference, stop: Instant) -> Result<()> {
        self.mutate(proof, Action::Attach(r), stop).await
    }
    pub async fn detach(&self, proof: A::Proof, r: Reference, stop: Instant) -> Result<()> {
        self.mutate(proof, Action::Detach(r), stop).await
    }
    pub async fn retire(&self, proof: A::Proof, stop: Instant) -> Result<()> {
        self.mutate(proof, Action::Retire, stop).await
    }
    async fn mutate(&self, proof: A::Proof, action: Action, stop: Instant) -> Result<()> {
        let g = self.transfer.guard(proof, action, stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            self.change(&g, deadline).await
        })
        .await
    }

    async fn change(&self, g: &Guard<A>, deadline: &mut Deadline) -> Result<()> {
        let local = &self.transfer.local;
        let id = &g.upload.source.version;
        self.catalog
            .run(local, g, deadline, true, async |tx| {
                let current = state(tx, local, &g.upload, true).await?;
                g.check()?;
                if let Action::Attach(r) | Action::Detach(r) = g.action {
                    if [r.id, r.purpose, r.logical_file].iter().any(Uuid::is_nil) {
                        return Err(Error::Input);
                    }
                    let sql = match g.action {
                        Action::Attach(_) if current == State::Ready => {
                            "INSERT INTO __nowui_file_ref(version,logical_file,purpose,reference)
                         VALUES($1,$2,$3,$4)"
                        }
                        Action::Detach(_) if matches!(current, State::Ready | State::Retiring) => {
                            "DELETE FROM __nowui_file_ref
                         WHERE version=$1 AND logical_file=$2 AND purpose=$3 AND reference=$4"
                        }
                        _ => return Err(Error::Conflict),
                    };
                    return one(tx
                        .execute(sql, &[id, &r.logical_file, &r.purpose, &r.id])
                        .await?);
                }
                let sql = transition(current, g.action)?;
                one(tx.execute(sql, &[id]).await?)
            })
            .await
    }

    /// 登记清理尝试后只执行一次。中断时保留 Removing，不能以重发代替核对。
    pub async fn reclaim(&self, proof: A::Proof, stop: Instant) -> Result<()> {
        let g = self.transfer.guard(proof, Action::Reclaim, stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            if self.status(&g, deadline).await? != State::Retiring {
                return Err(Error::Conflict);
            }
            let lock = self
                .transfer
                .local
                .io(g.clone(), |o, _| o.exclusive())
                .await?;
            self.change(&g, deadline).await?;
            self.transfer
                .local
                .io(g, move |o, g| o.reclaim(g, Some(lock)))
                .await
                .map_err(|_| Error::CommitUnknown)?;
            Ok(())
        })
        .await
    }

    pub async fn inspect_removal(&self, proof: A::Proof, stop: Instant) -> Result<Status> {
        let g = self.transfer.guard(proof, Action::InspectRemoval, stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            if !matches!(
                self.status(&g, deadline).await?,
                State::Removing | State::Removed
            ) {
                return Err(Error::Conflict);
            }
            self.transfer.local.io(g, |o, g| o.reclaim(g, None)).await
        })
        .await
    }
    pub async fn confirm_removal(&self, proof: A::Proof, stop: Instant) -> Result<()> {
        let g = self.transfer.guard(proof, Action::ConfirmRemoval, stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            if self.status(&g, deadline).await? != State::Removing
                || self
                    .transfer
                    .local
                    .io(g.clone(), |o, g| o.reclaim(g, None))
                    .await?
                    != Status::Verified
            {
                return Err(Error::Conflict);
            }
            self.change(&g, deadline).await
        })
        .await
    }
}

fn one(count: u64) -> Result<()> {
    if count == 1 {
        Ok(())
    } else {
        Err(Error::Conflict)
    }
}

impl<A: Authority> FileHandle<A> {
    pub async fn send(
        &self,
        proof: A::Proof,
        step: Step,
        body: Option<Vec<u8>>,
        stop: Instant,
    ) -> Result<()> {
        let g = self.transfer.guard(proof, Action::Upload(step), stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            if self.status(&g, deadline).await? != State::Uploading {
                return Err(Error::Conflict);
            }
            deadline.dispatch()?;
            self.transfer.send_step(g, body).await
        })
        .await
    }
    pub async fn inspect(&self, proof: A::Proof, step: Step, stop: Instant) -> Result<Status> {
        let g = self.transfer.guard(proof, Action::Inspect(step), stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            if !matches!(
                self.status(&g, deadline).await?,
                State::Uploading | State::Ready
            ) {
                return Err(Error::Conflict);
            }
            self.transfer.inspect_step(g, step).await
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
        let g = self
            .transfer
            .guard(proof, Action::Read(purpose, range), stop);
        Deadline::run_until(Some(g.stop), async |deadline| {
            if self.status(&g, deadline).await? != State::Ready {
                return Err(Error::Conflict);
            }
            let bytes = self.transfer.read_block(g.clone(), range).await?;
            if self.status(&g, deadline).await? != State::Ready {
                return Err(Error::Conflict);
            }
            Ok(bytes)
        })
        .await
    }
}

// 同一版本行锁后的新语句重新检查所有逻辑文件、占用及恢复点。
fn transition(state: State, action: Action) -> Result<&'static str> {
    match (state, action) {
        (State::Uploading, Action::Confirm) => {
            Ok("UPDATE __nowui_file SET state='ready' WHERE version=$1")
        }
        (State::Ready | State::Uploading, Action::Retire) => {
            Ok("UPDATE __nowui_file SET state='retiring' WHERE version=$1
             AND NOT EXISTS(SELECT FROM __nowui_file_ref WHERE version=$1)")
        }
        (State::Retiring, Action::Reclaim) => {
            Ok("UPDATE __nowui_file SET state='removing' WHERE version=$1
             AND retain_until<=clock_timestamp()
             AND NOT EXISTS(SELECT FROM __nowui_file_ref WHERE version=$1)")
        }
        (State::Removing, Action::ConfirmRemoval) => {
            Ok("UPDATE __nowui_file SET state='removed' WHERE version=$1")
        }
        _ => Err(Error::Conflict),
    }
}

#[test]
fn pending_deletion_cannot_restart_or_publish() {
    assert!(transition(State::Uploading, Action::Confirm).is_ok());
    assert!(transition(State::Ready, Action::Retire).is_ok());
    assert!(transition(State::Retiring, Action::Reclaim).is_ok());
    assert!(transition(State::Removing, Action::ConfirmRemoval).is_ok());
    for s in [State::Removing, State::Removed] {
        assert!(transition(s, Action::Reclaim).is_err());
        assert!(transition(s, Action::Confirm).is_err());
    }
}

#[test]
fn retention_has_no_fractional_microseconds() {
    use std::time::Duration;
    let epoch = SystemTime::UNIX_EPOCH;
    for ns in [0, 1, 999, 1000, 1001, 999_999_000, 999_999_999] {
        let delta = Duration::from_nanos(ns);
        for when in [epoch + delta, epoch - delta] {
            assert_eq!(validate_retention(when).is_ok(), ns % 1000 == 0);
        }
    }
}
