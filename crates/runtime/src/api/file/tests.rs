use super::*;
use std::{fs, os::unix::fs::DirBuilderExt, path::PathBuf};

// 共用默认进程唯一核对槽，两个完整传输用例各自独立占用。
static TRANSFER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(super) struct Root(PathBuf);
impl Drop for Root {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
pub(super) struct Permit;
impl Authority for Permit {
    type Proof = bool;
    fn allows(&self, _: Uuid, p: &bool, _: &Upload, a: Action) -> bool {
        *p && !matches!(a, Action::Read(Purpose::Preview, _))
    }
}
pub(super) fn fixture(bytes: &[u8]) -> (Root, Transfer<Permit>) {
    let root = Root(
        std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(Uuid::new_v4().to_string()),
    );
    fs::DirBuilder::new().mode(0o700).create(&root.0).unwrap();
    let local = Local::bind(&root.0, Uuid::new_v4(), Uuid::new_v4()).unwrap();
    let upload = Upload {
        id: Uuid::new_v4(),
        source: Version {
            file: Uuid::new_v4(),
            version: Uuid::new_v4(),
            binding: local.binding,
            length: bytes.len() as u64,
            digest: hash(bytes),
        },
        part_bytes: 4,
        digests: bytes.chunks(4).map(hash).collect(),
    };
    (
        root,
        Transfer::bind(local, Arc::new(Permit), upload).unwrap(),
    )
}
fn stop() -> Instant {
    Instant::now() + capacity::WORK_LIMIT
}

#[tokio::test]
async fn pinned_parts_and_independent_confirmation() {
    let _only = TRANSFER.lock().await;
    let bytes = b"0123456789";
    let (_root, mut x) = fixture(bytes);
    let end = Step::Complete;
    assert_eq!(x.send(true, end, None, stop()).await, Err(Error::Conflict));
    assert!(matches!(
        x.inspect(true, end, stop()).await,
        Ok(Status::NotReserved)
    ));
    for (i, b) in bytes.chunks(4).enumerate() {
        x.send(true, Step::Part(i), Some(b.to_vec()), stop())
            .await
            .unwrap();
        assert_eq!(
            x.send(true, Step::Part(i), Some(b.to_vec()), stop()).await,
            Err(Error::Conflict)
        );
    }
    x.send(true, end, None, stop()).await.unwrap();
    assert!(matches!(
        x.inspect(false, end, stop()).await,
        Err(Error::Forbidden)
    ));
    assert!(matches!(
        x.inspect(true, end, stop()).await,
        Ok(Status::Verified)
    ));
    assert_eq!(x.send(true, end, None, stop()).await, Err(Error::Conflict));
    let mut range = Block {
        start: 2,
        end: 5,
        digest: hash(&bytes[2..6]),
    };
    assert_eq!(
        x.read(true, Purpose::Preview, Some(range), stop()).await,
        Err(Error::Forbidden)
    );
    assert_eq!(
        x.read(true, Purpose::Download, Some(range), stop())
            .await
            .unwrap(),
        &bytes[2..6]
    );
    range.digest = [0; 32];
    assert_eq!(
        x.read(true, Purpose::Download, Some(range), stop()).await,
        Err(Error::Protection)
    );
    range.end = 10;
    assert_eq!(
        x.read(true, Purpose::Download, Some(range), stop()).await,
        Err(Error::Input)
    );
    Arc::get_mut(&mut x.upload).unwrap().source.version = Uuid::new_v4();
    assert!(matches!(
        x.inspect(true, end, stop()).await,
        Err(Error::Protection)
    ));
}

#[tokio::test]
async fn empty_requires_eof_and_failed_assembly_is_not_replayed() {
    let _only = TRANSFER.lock().await;
    let (_a, x) = fixture(b"");
    x.send(true, Step::Complete, None, stop()).await.unwrap();
    assert!(
        x.read(true, Purpose::Download, None, stop())
            .await
            .unwrap()
            .is_empty()
    );
    let path = x
        .local
        .object(&x.upload)
        .unwrap()
        .path(Step::Complete, false);
    fs::remove_file(&path).unwrap();
    fs::write(&path, b"x").unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o400)).unwrap();
    assert!(matches!(
        x.inspect(true, Step::Complete, stop()).await,
        Err(Error::Protection)
    ));
    let (_b, mut bad) = fixture(b"x");
    Arc::get_mut(&mut bad.upload).unwrap().source.digest = hash(b"y");
    bad.send(true, Step::Part(0), Some(vec![b'x']), stop())
        .await
        .unwrap();
    assert_eq!(
        bad.send(true, Step::Complete, None, stop()).await,
        Err(Error::Protection)
    );
    assert!(matches!(
        bad.inspect(true, Step::Complete, stop()).await,
        Ok(Status::Unknown)
    ));
    assert_eq!(
        bad.send(true, Step::Complete, None, stop()).await,
        Err(Error::Conflict)
    );
}

#[test]
fn removing_one_version_requires_exclusive_access_and_leaves_a_tombstone() {
    let (_root, x) = fixture(b"");
    let o = x.local.object(&x.upload).unwrap();
    let g = x.guard(true, Action::Reclaim, stop());
    let reader = o.pin(true).unwrap().unwrap();
    assert_eq!(o.exclusive().unwrap_err(), Error::Busy);
    drop(reader);
    let lock = o.exclusive().unwrap();
    assert_eq!(o.pin(false).unwrap_err(), Error::Busy);
    assert!(matches!(o.reclaim(&g, Some(lock)), Ok(Status::Verified)));
    assert!(matches!(o.reclaim(&g, None), Ok(Status::Verified)));
    assert_eq!(o.pin(true).unwrap_err(), Error::Conflict);
    assert_eq!(o.exclusive().unwrap_err(), Error::Conflict);
}

impl Transfer<Permit> {
    async fn send(&self, p: bool, s: Step, b: Option<Vec<u8>>, t: Instant) -> Result<()> {
        self.send_step(self.guard(p, Action::Upload(s), t), b).await
    }
    async fn inspect(&self, p: bool, s: Step, t: Instant) -> Result<Status> {
        self.inspect_step(self.guard(p, Action::Inspect(s), t), s)
            .await
    }
    async fn read(
        &self,
        p: bool,
        purpose: Purpose,
        r: Option<Block>,
        t: Instant,
    ) -> Result<Vec<u8>> {
        self.read_block(self.guard(p, Action::Read(purpose, r), t), r)
            .await
    }
}

#[test]
fn visible_link_is_not_confirmation_during_publication() {
    let (_root, x) = fixture(b"");
    let obj = x.local.object(&x.upload).unwrap();
    let g = x.guard(true, Action::Upload(Step::Complete), stop());
    obj.send(&g, Step::Complete, None).unwrap();
    let path = obj.path(Step::Complete, false);
    let staged = path.with_extension("staged");
    fs::rename(&path, &staged).unwrap();
    let writer = fs::File::open(&staged).unwrap();
    writer.try_lock().unwrap();
    fs::hard_link(&staged, &path).unwrap();
    let check = x.guard(true, Action::Inspect(Step::Complete), stop());
    assert!(matches!(
        obj.inspect(&check, Step::Complete),
        Ok(Status::Unknown)
    ));
    assert_eq!(obj.send(&g, Step::Complete, None), Err(Error::Conflict));
    drop(writer);
    assert!(matches!(
        obj.inspect(&check, Step::Complete),
        Ok(Status::Verified)
    ));
}

#[tokio::test]
async fn recovery_and_physical_removal_have_independent_capacity() {
    let _only = TRANSFER.lock().await;
    let pool = capacity::process();
    let _online = capacity::admit(&pool.online, MAX_REQUEST_BYTES).unwrap();
    let _query = capacity::admit(Action::Inspect(Step::Complete).budget(), 1).unwrap();
    let _clean = capacity::admit(Action::Reclaim.budget(), 1).unwrap();
    assert!(matches!(
        capacity::admit(Action::Metadata.budget(), 0),
        Err(Error::Busy)
    ));
    assert!(matches!(
        capacity::admit(Action::ConfirmRemoval.budget(), 0),
        Err(Error::Busy)
    ));
    assert!(matches!(
        capacity::admit(Action::Upload(Step::Part(0)).budget(), 1),
        Err(Error::Busy)
    ));
    assert!(std::ptr::eq(
        Action::InspectRemoval.budget(),
        &pool.recovery
    ));
    assert!(std::ptr::eq(Action::Reclaim.budget(), &pool.background));
}
