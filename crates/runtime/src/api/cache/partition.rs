//! 按当前可见范围隔离的进程内缓存。锁只保护索引和加载登记，取数、等待和编码都在锁外。
use super::{Budget, Counts, Policy};
use crate::api::{Error, Result, output};
use hmac::{Hmac, KeyInit, Mac};
use lru::LruCache;
use serde_json::Value;
use sha2::Sha256;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio::sync::{OwnedSemaphorePermit, watch};
use uuid::Uuid;

type Token = [u8; 32];
type Row = Arc<Entry>;
type Waiting = watch::Receiver<Option<Row>>;

struct Entry {
    data: Option<Box<[u8]>>,
    expires: Instant,
    // 从缓存淘汰后，仍在分发的值也占用预算。
    _space: OwnedSemaphorePermit,
}

pub(super) struct Partition {
    salt: Hmac<Sha256>,
    budget: Budget,
    policy: Policy,
    _slots: OwnedSemaphorePermit,
    state: Mutex<State>,
}

struct State {
    generation: u64,
    values: LruCache<Token, (u64, Row)>,
    work: BTreeMap<(u64, Token), watch::Sender<Option<Row>>>,
}

struct Batch<'a> {
    partition: &'a Partition,
    generation: u64,
    start: Instant,
    owned: Vec<(Uuid, Token)>,
    ready: BTreeMap<Uuid, Row>,
    waiting: Vec<(Uuid, Waiting)>,
}

// 任一阶段失败或超时都撤掉本批登记。等待者收到关闭，不会各自再去抢同一批键。
impl Drop for Batch<'_> {
    fn drop(&mut self) {
        if !self.owned.is_empty() {
            let mut state = self.partition.state.lock().expect("缓存锁异常");
            for (_, token) in &self.owned {
                state.work.remove(&(self.generation, *token));
            }
        }
    }
}

impl Partition {
    pub(super) fn new(budget: Budget, policy: Policy) -> Result<Self> {
        let slots = budget
            .entries
            .clone()
            .try_acquire_many_owned(policy.entries.get().try_into().map_err(|_| Error::Plan)?)
            .map_err(|_| Error::Busy)?;
        let mut random = [0; 32];
        getrandom::fill(&mut random).map_err(|_| Error::Database)?;
        Ok(Self {
            salt: Hmac::new_from_slice(&random).map_err(|_| Error::Plan)?,
            budget,
            policy,
            _slots: slots,
            state: Mutex::new(State {
                generation: 0,
                values: LruCache::sparse(policy.entries),
                work: BTreeMap::new(),
            }),
        })
    }

    fn token(&self, id: Uuid) -> Token {
        let mut mac = self.salt.clone();
        mac.update(id.as_bytes());
        mac.finalize().into_bytes().into()
    }

    pub(super) fn advance(&self, generation: u64) -> Result<()> {
        let mut state = self.state.lock().expect("缓存锁异常");
        if generation < state.generation {
            return Err(Error::Protection);
        }
        state.generation = generation;
        Ok(())
    }

    fn plan(&self, generation: u64, ids: &[Uuid], counts: &mut Counts) -> Result<Batch<'_>> {
        let mut batch = Batch {
            partition: self,
            generation,
            start: Instant::now(),
            owned: vec![],
            ready: BTreeMap::new(),
            waiting: vec![],
        };
        let tokens: Vec<_> = ids.iter().map(|id| (*id, self.token(*id))).collect();
        let mut state = self.state.lock().expect("缓存锁异常");
        if generation < state.generation {
            return Err(Error::Protection);
        }
        state.generation = generation;
        for (id, token) in tokens {
            if let Some((version, row)) = state.values.get(&token) {
                if *version == generation && batch.start < row.expires {
                    counts.hits += 1;
                    counts.negative_hits += usize::from(row.data.is_none());
                    batch.ready.insert(id, row.clone());
                    continue;
                }
                state.values.pop(&token);
            }
            if let Some(sender) = state.work.get(&(generation, token)) {
                batch.waiting.push((id, sender.subscribe()));
                counts.shared += 1;
            } else {
                state
                    .work
                    .insert((generation, token), watch::channel(None).0);
                batch.owned.push((id, token));
            }
        }
        Ok(batch)
    }
}

impl Batch<'_> {
    fn reserve(&self, bytes: usize) -> Result<OwnedSemaphorePermit> {
        // 大项最多尝试淘汰一小批。预算仍不足时明确拒绝，不扫描整个分区。
        let size = u32::try_from(bytes).map_err(|_| Error::Limit)?;
        let claim = || {
            self.partition
                .budget
                .bytes
                .clone()
                .try_acquire_many_owned(size)
        };
        if let Ok(space) = claim() {
            return Ok(space);
        }
        let mut state = self.partition.state.lock().expect("缓存锁异常");
        if state.generation != self.generation {
            return Err(Error::Protection);
        }
        for _ in 0..8 {
            if state.values.pop_lru().is_none() {
                break;
            }
            if let Ok(space) = claim() {
                return Ok(space);
            }
        }
        Err(Error::Busy)
    }

    // 查无仅来自完整、已核权的集合读取。库错误和取消不经过这里。
    fn encode(&self, mut rows: BTreeMap<Uuid, Value>) -> Result<Vec<Row>> {
        let mut entries = Vec::with_capacity(self.owned.len());
        let policy = self.partition.policy;
        for (id, token) in &self.owned {
            let data = rows
                .remove(id)
                .map(|v| output::encode(&v))
                .transpose()?
                .map(Vec::into_boxed_slice);
            let age = if data.is_none() {
                policy.negative_age.unwrap_or(policy.max_age)
            } else {
                policy.max_age
            };
            // 只向前分散到期点，绝不以填充时刻重新起算。
            let ttl = age - (age / 2560) * token[0] as u32;
            let expires = self
                .start
                .checked_add(ttl)
                .ok_or(Error::Plan)?
                .min(policy.expires);
            let space = self.reserve(data.as_ref().map_or(1, |bytes| bytes.len()))?;
            entries.push(Arc::new(Entry {
                data,
                expires,
                _space: space,
            }));
        }
        if !rows.is_empty() {
            return Err(Error::Database);
        }
        Ok(entries)
    }

    fn publish(&mut self, entries: Vec<Row>, counts: &mut Counts) -> Result<()> {
        let mut state = self.partition.state.lock().expect("缓存锁异常");
        let now = Instant::now();
        if state.generation != self.generation || entries.iter().any(|row| row.expires <= now) {
            return Err(Error::Protection);
        }
        for ((id, token), row) in self.owned.drain(..).zip(entries) {
            let sender = state
                .work
                .remove(&(self.generation, token))
                .expect("本批拥有加载登记");
            if row.data.is_some() || self.partition.policy.negative_age.is_some() {
                state.values.put(token, (self.generation, row.clone()));
                counts.filled += 1;
            }
            self.ready.insert(id, row.clone());
            let _ = sender.send(Some(row));
        }
        Ok(())
    }

    async fn finish(mut self) -> Result<(Vec<Value>, Instant)> {
        for (id, mut receiver) in self.waiting.drain(..) {
            receiver.changed().await.map_err(|_| Error::Busy)?;
            let row = receiver.borrow_and_update().clone().ok_or(Error::Busy)?;
            self.ready.insert(id, row);
        }
        let mut expires = self.partition.policy.expires;
        let mut bytes = 0;
        let mut values = Vec::new();
        for row in self.ready.values() {
            expires = expires.min(row.expires);
            if let Some(data) = &row.data {
                bytes += data.len();
                if bytes > 256 * 1024 {
                    return Err(Error::Limit);
                }
                values.push(serde_json::from_slice(data).map_err(|_| Error::Database)?);
            }
        }
        self.partition.advance(self.generation)?;
        if Instant::now() >= expires {
            return Err(Error::Protection);
        }
        Ok((values, expires))
    }
}

impl Partition {
    pub(super) async fn read(
        &self,
        generation: u64,
        ids: &[Uuid],
        counts: &mut Counts,
        load: impl AsyncFnOnce(Vec<Uuid>) -> Result<BTreeMap<Uuid, Value>>,
        current: impl Fn() -> Result<()>,
    ) -> Result<(Vec<Value>, Instant)> {
        let mut batch = self.plan(generation, ids, counts)?;
        // 先一次发出本批承担的全部键，再等其他批。每批最多一次回源。
        if !batch.owned.is_empty() {
            let keys = batch.owned.iter().map(|(key, _)| *key).collect();
            current()?;
            counts.loaded = batch.owned.len();
            let loaded = load(keys).await?;
            counts.loaded_rows = Some(loaded.len());
            current()?;
            let encoded = batch.encode(loaded)?;
            current()?;
            batch.publish(encoded, counts)?;
        }
        batch.finish().await
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
