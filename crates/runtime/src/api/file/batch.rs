//! 单安装内的集合引用。变更和快照核对共享定位，不把当前引用当作历史提交依据。
use super::super::{db::Lease, input::MAX_ITEMS};
use super::*;
use std::collections::{BTreeMap, BTreeSet};
use tokio_postgres::{IsolationLevel, Row, Transaction};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Attach,
    Detach,
    DetachAndRetireIfUnused,
}

#[derive(Clone, Copy)]
pub struct Change<'a> {
    pub upload: &'a Upload,
    pub reference: Reference,
    pub kind: ChangeKind,
}

/// 按原请求顺序返回实际定位及当前是否存在，核对不保证该项由哪次提交写入。
pub struct ItemState {
    pub version: Uuid,
    pub reference: Reference,
    pub present: bool,
}
pub struct Remaining {
    pub version: Uuid,
    pub logical_file: Uuid,
    pub purpose: Uuid,
    pub count: usize,
}
pub struct ReferenceBatch {
    pub items: Vec<ItemState>,
    pub remaining: Vec<Remaining>,
    /// 本次实际标记退役的版本。仅在变更时返回，核对时为 None。
    pub retired: Option<Vec<Uuid>>,
}

/// 持有至提交确认。未知或取消时，宿主须封住原提交范围，禁止按失败重发。
pub trait CommitPermit: Send {
    fn uncertain(&mut self);
}

/// 宿主按同一完整资格核准整组及所有相关版本的剩余用途统计。
/// 核对资格与写入资格独立；授权变化必须换修订，撤权须与提交互斥。
pub trait BatchAuthority: Authority {
    type Permit<'a>: CommitPermit
    where
        Self: 'a;
    fn revision(
        &self,
        scope: Uuid,
        proof: &Self::Proof,
        items: &[Change<'_>],
        read_only: bool,
    ) -> Option<Uuid>;
    /// 尝试取得覆盖同一范围与修订的提交保护。不得阻塞，持有期间仍须允许同步核权。
    fn try_commit(
        &self,
        scope: Uuid,
        proof: &Self::Proof,
        revision: Uuid,
    ) -> Option<Self::Permit<'_>>;
}

struct Pending<P: CommitPermit>(Option<P>);
impl<P: CommitPermit> Drop for Pending<P> {
    fn drop(&mut self) {
        if let Some(p) = &mut self.0 {
            p.uncertain()
        }
    }
}

type Key = (Uuid, Uuid, Uuid, Uuid);
fn key(row: &Row) -> Result<Key> {
    Ok((
        row.try_get(0)?,
        row.try_get(1)?,
        row.try_get(2)?,
        row.try_get(3)?,
    ))
}

struct Batch {
    versions: Vec<Uuid>,
    manifests: Vec<String>,
    keys: Vec<Key>,
    adds: BTreeSet<Key>,
    drops: BTreeSet<Key>,
    retire: BTreeSet<Uuid>,
    bytes: usize,
}

impl Batch {
    fn prepare(local: &Local, items: &[Change<'_>]) -> Result<Self> {
        if items.is_empty() || items.len() > MAX_ITEMS {
            return Err(Error::Limit);
        }
        let mut origins = BTreeMap::<Uuid, (&Upload, String)>::new();
        let mut seen = BTreeSet::new();
        let mut keys = Vec::with_capacity(items.len());
        let mut adds = BTreeSet::new();
        let mut drops = BTreeSet::new();
        let mut retire = BTreeSet::new();
        // 每原项预留定位、返回和参数；分片清单只按不同原版本计算一次。
        let mut bytes = items.len() * 256 + MAX_ITEMS * 128;
        for change in items {
            let u = change.upload;
            let v = u.source.version;
            let r = change.reference;
            u.validate()?;
            if u.source.binding != local.binding {
                return Err(Error::Protection);
            }
            if [r.logical_file, r.id, r.purpose].iter().any(Uuid::is_nil)
                || !seen.insert((r.logical_file, r.purpose, r.id))
            {
                return Err(Error::Input);
            }
            if let Some((prior, _)) = origins.get(&v) {
                if prior.id != u.id
                    || prior.source != u.source
                    || prior.part_bytes != u.part_bytes
                    || prior.digests != u.digests
                {
                    return Err(Error::Input);
                }
            } else {
                bytes += u.digests.len() * 32;
                if bytes > MAX_REQUEST_BYTES {
                    return Err(Error::Limit);
                }
                origins.insert(v, (u, u.fingerprint(local.scope)?));
            }
            let k = (v, r.logical_file, r.purpose, r.id);
            keys.push(k);
            if change.kind == ChangeKind::Attach {
                adds.insert(k);
            } else {
                drops.insert(k);
                if change.kind == ChangeKind::DetachAndRetireIfUnused {
                    retire.insert(v);
                }
            }
        }
        let (versions, manifests) = origins
            .into_iter()
            .map(|(id, (_, hash))| (id, hash))
            .unzip();
        Ok(Self {
            versions,
            manifests,
            keys,
            adds,
            drops,
            retire,
            bytes,
        })
    }

    async fn lock(&self, tx: &Transaction<'_>, read_only: bool) -> Result<()> {
        let sql = if read_only {
            "SELECT version,manifest,state FROM __nowui_file WHERE version=ANY($1) ORDER BY version"
        } else {
            "SELECT version,manifest,state FROM __nowui_file WHERE version=ANY($1) ORDER BY version FOR UPDATE"
        };
        let rows = tx.query(sql, &[&self.versions]).await?;
        if rows.len() != self.versions.len() {
            return Err(Error::Conflict);
        }
        for (i, row) in rows.iter().enumerate() {
            if row.try_get::<_, Uuid>(0)? != self.versions[i]
                || row.try_get::<_, &str>(1)? != self.manifests[i]
            {
                return Err(Error::Protection);
            }
            if !read_only && row.try_get::<_, &str>(2)? != "ready" {
                return Err(Error::Conflict);
            }
        }
        Ok(())
    }

    async fn change(tx: &Transaction<'_>, keys: &BTreeSet<Key>, insert: bool) -> Result<()> {
        if keys.is_empty() {
            return Ok(());
        }
        let sql = if insert {
            "INSERT INTO __nowui_file_ref(version,logical_file,purpose,reference)
             SELECT * FROM unnest($1::uuid[],$2::uuid[],$3::uuid[],$4::uuid[])
             RETURNING version,logical_file,purpose,reference"
        } else {
            "DELETE FROM __nowui_file_ref r USING
             unnest($1::uuid[],$2::uuid[],$3::uuid[],$4::uuid[]) AS k(v,f,p,i)
             WHERE (r.version,r.logical_file,r.purpose,r.reference)=(k.v,k.f,k.p,k.i)
             RETURNING r.version,r.logical_file,r.purpose,r.reference"
        };
        let vs: Vec<_> = keys.iter().map(|k| k.0).collect();
        let fs: Vec<_> = keys.iter().map(|k| k.1).collect();
        let ps: Vec<_> = keys.iter().map(|k| k.2).collect();
        let ids: Vec<_> = keys.iter().map(|k| k.3).collect();
        let rows = tx.query(sql, &[&vs, &fs, &ps, &ids]).await?;
        if rows.len() != keys.len()
            || rows.iter().map(key).collect::<Result<BTreeSet<_>>>()? != *keys
        {
            return Err(Error::Conflict);
        }
        Ok(())
    }

    fn summarize(&self, rows: Vec<Key>, read_only: bool) -> Result<ReferenceBatch> {
        if rows.len() > MAX_ITEMS {
            return Err(Error::Limit);
        }
        let mut counts = BTreeMap::new();
        let mut present = BTreeSet::new();
        let mut candidates = self.retire.clone();
        for k in rows {
            if self.versions.binary_search(&k.0).is_err() || !present.insert(k) {
                return Err(Error::Protection);
            }
            candidates.remove(&k.0);
            *counts.entry((k.0, k.1, k.2)).or_insert(0) += 1;
        }
        let mut items = Vec::with_capacity(self.keys.len());
        for k in &self.keys {
            let exists = present.contains(k);
            if !read_only && exists != self.adds.contains(k) {
                return Err(Error::Protection);
            }
            items.push(ItemState {
                version: k.0,
                reference: Reference {
                    logical_file: k.1,
                    purpose: k.2,
                    id: k.3,
                },
                present: exists,
            });
        }
        let remaining = counts
            .into_iter()
            .map(|((version, logical_file, purpose), count)| Remaining {
                version,
                logical_file,
                purpose,
                count,
            })
            .collect();
        Ok(ReferenceBatch {
            items,
            remaining,
            retired: (!read_only).then(|| candidates.into_iter().collect()),
        })
    }

    async fn apply(&self, tx: &Transaction<'_>, read_only: bool) -> Result<ReferenceBatch> {
        if !read_only {
            Self::change(tx, &self.drops, false).await?;
            Self::change(tx, &self.adds, true).await?;
        }
        // 锁后新语句查齐所有逻辑文件，超出预算整批停止。
        let rows = tx
            .query(
                "SELECT version,logical_file,purpose,reference FROM __nowui_file_ref
            WHERE version=ANY($1) ORDER BY version,logical_file,purpose,reference LIMIT $2",
                &[&self.versions, &(MAX_ITEMS as i64 + 1)],
            )
            .await?;
        let result = self.summarize(rows.iter().map(key).collect::<Result<_>>()?, read_only)?;
        if let Some(ids) = &result.retired
            && !ids.is_empty()
        {
            let rows=tx.query("UPDATE __nowui_file f SET state='retiring' WHERE version=ANY($1) AND state='ready'
                AND NOT EXISTS(SELECT FROM __nowui_file_ref r WHERE r.version=f.version) RETURNING version",&[ids]).await?;
            let mut actual = rows
                .iter()
                .map(|r| r.try_get::<_, Uuid>(0))
                .collect::<std::result::Result<Vec<_>, _>>()?;
            actual.sort_unstable();
            if actual != *ids {
                return Err(Error::Protection);
            }
        }
        Ok(result)
    }
}

impl<A: BatchAuthority> Store<A> {
    fn authorize(&self, proof: &A::Proof, items: &[Change<'_>], read_only: bool) -> Result<Uuid> {
        let scope = self.local.scope;
        let revision = self
            .authority
            .revision(scope, proof, items, read_only)
            .filter(|id| !id.is_nil())
            .ok_or(Error::Forbidden)?;
        for c in items {
            let r = c.reference;
            let allows = |a| self.authority.allows(scope, proof, c.upload, a);
            let permitted = if read_only {
                allows(Action::InspectReference(r))
            } else {
                match c.kind {
                    ChangeKind::Attach => allows(Action::Attach(r)),
                    ChangeKind::Detach => allows(Action::Detach(r)),
                    ChangeKind::DetachAndRetireIfUnused => {
                        allows(Action::Detach(r)) && allows(Action::Retire)
                    }
                }
            };
            if !permitted {
                return Err(Error::Forbidden);
            }
        }
        Ok(revision)
    }

    pub async fn change_references(
        &self,
        proof: &A::Proof,
        items: &[Change<'_>],
        stop: Instant,
    ) -> Result<ReferenceBatch> {
        self.references(proof, items, false, stop).await
    }
    pub async fn inspect_references(
        &self,
        proof: &A::Proof,
        items: &[Change<'_>],
        stop: Instant,
    ) -> Result<ReferenceBatch> {
        self.references(proof, items, true, stop).await
    }

    async fn references(
        &self,
        proof: &A::Proof,
        items: &[Change<'_>],
        read_only: bool,
        stop: Instant,
    ) -> Result<ReferenceBatch> {
        Deadline::run_until(Some(stop), async |deadline| {
            let batch = Batch::prepare(&self.local, items)?;
            let pool = capacity::process();
            let _permit = capacity::admit(
                if read_only {
                    &pool.recovery
                } else {
                    &pool.online
                },
                batch.bytes,
            )?;
            let revision = self.authorize(proof, items, read_only)?;
            let current = || {
                if self.authorize(proof, items, read_only)? != revision {
                    return Err(Error::Forbidden);
                }
                Ok(())
            };
            let mut conn = Lease::acquire(&self.catalog.pool).await?;
            let level = if read_only {
                IsolationLevel::RepeatableRead
            } else {
                IsolationLevel::ReadCommitted
            };
            let tx = conn
                .client()
                .build_transaction()
                .isolation_level(level)
                .read_only(read_only)
                .start()
                .await?;
            self.catalog.verify(&tx, &self.local).await?;
            batch.lock(&tx, read_only).await?;
            current()?;
            let result = batch.apply(&tx, read_only).await?;
            if read_only {
                tx.commit().await?;
            } else {
                let fence = self
                    .authority
                    .try_commit(self.local.scope, proof, revision)
                    .ok_or(Error::Forbidden)?;
                current()?;
                deadline.dispatch()?;
                let mut guard = Pending(Some(fence));
                tx.commit().await.map_err(|_| Error::CommitUnknown)?;
                guard.0.take();
            }
            conn.release();
            current()?;
            Ok(result)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Permit<'a>(&'a AtomicBool);
    impl CommitPermit for Permit<'_> {
        fn uncertain(&mut self) {
            self.0.store(true, Ordering::Release)
        }
    }
    #[test]
    fn cancelled_confirmation_stops_the_original_authority() {
        let unknown = AtomicBool::new(false);
        let mut ok = Pending(Some(Permit(&unknown)));
        ok.0.take();
        drop(ok);
        assert!(!unknown.load(Ordering::Acquire));
        drop(Pending(Some(Permit(&unknown))));
        assert!(unknown.load(Ordering::Acquire));
    }

    fn reference() -> Reference {
        Reference {
            logical_file: Uuid::new_v4(),
            purpose: Uuid::new_v4(),
            id: Uuid::new_v4(),
        }
    }
    #[test]
    fn lock_order_and_result_order_are_independent() {
        let (_root, t) = super::super::tests::fixture(b"");
        let u = &*t.upload;
        let second = Upload {
            id: Uuid::new_v4(),
            source: Version {
                version: Uuid::new_v4(),
                ..u.source
            },
            part_bytes: 4,
            digests: vec![],
        };
        let mut uploads = [u, &second];
        uploads.sort_by_key(|u| std::cmp::Reverse(u.source.version));
        let items = uploads.map(|upload| Change {
            upload,
            reference: reference(),
            kind: ChangeKind::DetachAndRetireIfUnused,
        });
        let b = Batch::prepare(&t.local, &items).unwrap();
        assert!(b.versions[0] < b.versions[1]);
        assert!(matches!(
            Batch::prepare(&t.local, &[items[0], items[0]]),
            Err(Error::Input)
        ));
        assert!(matches!(
            Batch::prepare(&t.local, &[items[0]; MAX_ITEMS + 1]),
            Err(Error::Limit)
        ));
        let extra = (
            b.versions[1],
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let result = b.summarize(vec![extra], false).unwrap();
        assert_eq!(result.retired, Some(vec![b.versions[0]]));
        assert_eq!(result.remaining.len(), 1);
        assert_eq!(result.items[0].version, b.versions[1]);
        assert_eq!(result.items[1].version, b.versions[0]);
        assert!(matches!(
            b.summarize(vec![extra; MAX_ITEMS + 1], false),
            Err(Error::Limit)
        ));
        assert!(matches!(
            b.summarize(vec![b.keys[0]], false),
            Err(Error::Protection)
        ));
        let mut swapped = b.keys.clone();
        swapped[0].2 = swapped[1].2;
        let read = b.summarize(swapped, true).unwrap();
        assert!(!read.items[0].present && read.items[1].present && read.retired.is_none());
    }
}
