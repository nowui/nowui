//! 只允许独占空模式装配。固定键集不支持并行增删或装配外写者。
//! 双写期间只读一个完整槽，切换、退回和撤旧均独占 Store。
use super::*;
use crate::api::capacity;
use std::collections::BTreeMap;
use tokio_postgres::{Row, Transaction};

#[cfg(test)]
mod tests;

type MissingTags = [Option<Vec<u8>>; 2];

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LookupSlot {
    Primary,
    Secondary,
}

impl LookupSlot {
    pub(super) fn other(self) -> Self {
        match self {
            Self::Primary => Self::Secondary,
            Self::Secondary => Self::Primary,
        }
    }
    pub(super) fn prefix(self) -> &'static str {
        match self {
            Self::Primary => "",
            Self::Secondary => "next_",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LookupStep {
    Begin,
    Rebuild(Uuid),
    Select(Uuid, LookupSlot),
    Retire(Uuid),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct LookupRow {
    pub key: Uuid,
    pub version: i64,
    pub revisions: [i64; 2],
}

pub(super) struct LookupState {
    keys: Vec<Uuid>,
    active: LookupSlot,
    pending: Option<(Uuid, LookupSlot)>,
}

impl LookupState {
    pub(super) fn new(enabled: bool, seed: &[Seed<'_>]) -> Result<Self> {
        let mut keys = Vec::new();
        if enabled {
            if seed.is_empty() || seed.len() > crate::api::input::MAX_ITEMS {
                return Err(Error::Input);
            }
            keys.extend(seed.iter().map(|s| s.key));
            keys.sort_unstable();
            if keys.iter().any(Uuid::is_nil) || keys.windows(2).any(|w| w[0] == w[1]) {
                return Err(Error::Input);
            }
        }
        Ok(Self {
            keys,
            active: LookupSlot::Primary,
            pending: None,
        })
    }
    pub(super) fn rotatable(&self) -> bool {
        !self.keys.is_empty()
    }
    pub(super) fn active(&self) -> LookupSlot {
        self.active
    }
    pub(super) fn dual(&self) -> Option<Uuid> {
        self.pending.map(|p| p.0)
    }
    pub(super) fn read(&self, current: Uuid) -> (LookupSlot, Uuid) {
        match self.pending {
            Some((next, slot)) if slot != self.active => (slot, next),
            _ => (self.active, current),
        }
    }
    fn require(&self, previous: Uuid, next: Uuid) -> Result<()> {
        if previous.is_nil() || previous == next || next.is_nil() || self.dual() != Some(next) {
            return Err(Error::Protection);
        }
        Ok(())
    }
    fn require_selected(&self, previous: Uuid, next: Uuid) -> Result<()> {
        self.require(previous, next)?;
        if self.read(previous).1 != next {
            return Err(Error::Conflict);
        }
        Ok(())
    }

    fn promote_selected(&mut self) {
        self.active = self.active.other();
        self.pending = None;
    }

    fn check_coverage(&self, active: bool, spare: bool) -> Result<()> {
        if !active || spare != self.pending.is_some() {
            return Err(Error::Conflict);
        }
        Ok(())
    }

    fn batch(&self, rows: &[LookupRow]) -> Result<BTreeMap<Uuid, LookupRow>> {
        if rows.len() > crate::api::input::MAX_ITEMS {
            return Err(Error::Limit);
        }
        let mut by_key = BTreeMap::new();
        for row in rows {
            if row.key.is_nil()
                || row.version <= 0
                || row.revisions.iter().any(|v| !(1..=row.version).contains(v))
                || by_key.insert(row.key, *row).is_some()
            {
                return Err(Error::Input);
            }
            if self.keys.binary_search(&row.key).is_err() {
                return Err(Error::Forbidden);
            }
        }
        if by_key.is_empty() {
            return Err(Error::Input);
        }
        Ok(by_key)
    }
}

impl<'a, A: FieldAuthority, K: security::Authority> Store<'a, A, K> {
    fn lookup_scope(&self) -> Scope {
        Scope {
            environment: self.read.scope.environment,
            domain: self.read.scope.domain,
            purpose: Purpose::Lookup,
        }
    }

    fn authorize_lookup_step(&self, a: &A, service: Uuid, step: LookupStep) -> Result<()> {
        if service.is_nil()
            || !a.allows_lookup_rotation(self.writer.root, service, self.generation, step)
        {
            return Err(Error::Forbidden);
        }
        if self.target.changed() {
            return Err(Error::Protection);
        }
        Ok(())
    }

    /// 空备用槽才能开始。撤旧后的遗留依据不允许作为下一轮的起点。
    pub async fn begin_lookup_rotation(&mut self, service: Uuid, previous: Uuid) -> Result<Uuid> {
        if !self.lookup_state.rotatable()
            || self.rotation.is_some()
            || self.lookup_state.dual().is_some()
            || previous != self.generation
        {
            return Err(Error::Conflict);
        }
        let _guard = self.check_slots(service, LookupStep::Begin).await?;
        let next = protection(self.keys.begin_lookup(self.lookup_scope(), previous))?;
        self.lookup_state.pending = Some((next, self.lookup_state.active));
        Ok(next)
    }

    /// 只切换查找所读的槽。选回原槽仍维持双写。
    pub async fn select_lookup_generation(
        &mut self,
        service: Uuid,
        next: Uuid,
        slot: LookupSlot,
    ) -> Result<()> {
        self.lookup_state.require(self.generation, next)?;
        let _guard = self
            .check_slots(service, LookupStep::Select(next, slot))
            .await?;
        self.lookup_state.pending = Some((next, slot));
        Ok(())
    }

    /// 撤旧前须已经选读新槽。调用方还须独立核清回退依赖。
    pub async fn finish_lookup_rotation(&mut self, service: Uuid, next: Uuid) -> Result<()> {
        self.lookup_state.require_selected(self.generation, next)?;
        let _guard = self.check_slots(service, LookupStep::Retire(next)).await?;
        protection(
            self.keys
                .finish_lookup(self.lookup_scope(), self.generation, next),
        )?;
        self.lookup_state.promote_selected();
        self.generation = next;
        Ok(())
    }

    fn lookup_columns(&self) -> String {
        let a = self.lookup_state.active.prefix();
        let b = self.lookup_state.active.other().prefix();
        format!(
            "{},version,rev0,data0,{a}tag0,{b}tag0,rev1,data1,{a}tag1,{b}tag1",
            self.key
        )
    }

    // 只读核验完成后保留授权锁直至实际切换，调用者与提供方的状态变更之间不能挂起。
    async fn check_slots(
        &self,
        service: Uuid,
        step: LookupStep,
    ) -> Result<tokio::sync::RwLockReadGuard<'a, (Uuid, A)>> {
        let _permit = capacity::admit(&capacity::process().background, 0)?;
        capacity::read(self.check_slots_once(service, step)).await
    }

    async fn check_slots_once(
        &self,
        service: Uuid,
        step: LookupStep,
    ) -> Result<tokio::sync::RwLockReadGuard<'a, (Uuid, A)>> {
        let guard = self.source.current(None).await?;
        self.authorize_lookup_step(&guard.1, service, step)?;
        let revision = guard.0;
        drop(guard);
        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn
            .client()
            .build_transaction()
            .read_only(true)
            .start()
            .await?;
        self.check(&tx).await?;
        let rows = tx
            .query(
                &format!(
                    "SELECT {} FROM {} ORDER BY {} LIMIT 101",
                    self.lookup_columns(),
                    self.table,
                    self.key
                ),
                &[],
            )
            .await?;
        tx.commit().await?;
        conn.release();
        let guard = self.source.current(Some(revision)).await?;
        self.authorize_lookup_step(&guard.1, service, step)?;
        if rows.len() != self.lookup_state.keys.len() {
            return Err(Error::Protection);
        }
        for (row, key) in rows.iter().zip(&self.lookup_state.keys) {
            if row.try_get::<_, Uuid>(0)? != *key {
                return Err(Error::Protection);
            }
            for index in [4, 8] {
                self.lookup_state.check_coverage(
                    row.try_get::<_, Option<&[u8]>>(index)?.is_some(),
                    row.try_get::<_, Option<&[u8]>>(index + 1)?.is_some(),
                )?;
            }
            if let Some(next) = self.lookup_state.dual()
                && self
                    .rebuild_fields(row, service, next)?
                    .iter()
                    .any(Option::is_some)
            {
                return Err(Error::Protection);
            }
        }
        self.authorize_lookup_step(&guard.1, service, step)?;
        Ok(guard)
    }

    fn rebuild_fields(&self, row: &Row, service: Uuid, next: Uuid) -> Result<MissingTags> {
        let mut tags = [None, None];
        for (i, c) in self.columns.iter().enumerate() {
            let offset = 2 + 4 * i;
            let item = protection(c.lookup.restore(
                row.try_get(0)?,
                field_revision(row.try_get(offset)?)?,
                row.try_get(offset + 1)?,
            ))?;
            let old = row
                .try_get::<_, Option<&[u8]>>(offset + 2)?
                .ok_or(Error::Protection)?;
            tags[i] = protection(c.lookup.reindex(
                self.keys,
                service,
                &item,
                (self.generation, next),
                old,
                row.try_get(offset + 3)?,
            ))?;
        }
        Ok(tags)
    }

    /// 以锁内读取的两列原修订为准，只填补缺口。返回实际补齐的字段数。
    pub async fn rebuild_lookup_batch(
        &self,
        service: Uuid,
        next: Uuid,
        rows: &[LookupRow],
    ) -> Result<usize> {
        let _permit =
            capacity::admit(&capacity::process().background, std::mem::size_of_val(rows))?;
        capacity::Deadline::run(async |deadline| {
            self.rebuild_lookup_batch_once(service, next, rows, deadline)
                .await
        })
        .await
    }

    async fn rebuild_lookup_batch_once(
        &self,
        service: Uuid,
        next: Uuid,
        rows: &[LookupRow],
        deadline: &mut capacity::Deadline,
    ) -> Result<usize> {
        self.lookup_state.require(self.generation, next)?;
        let expected = self.lookup_state.batch(rows)?;
        let step = LookupStep::Rebuild(next);
        let initial = self.source.current(None).await?;
        self.authorize_lookup_step(&initial.1, service, step)?;
        let revision = initial.0;
        drop(initial);
        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn.client().transaction().await?;
        self.check(&tx).await?;
        let keys: Vec<_> = expected.keys().copied().collect();
        let locked = tx
            .query(
                &format!(
                    "SELECT {} FROM {} WHERE {}=ANY($1) ORDER BY {} FOR UPDATE",
                    self.lookup_columns(),
                    self.table,
                    self.key,
                    self.key
                ),
                &[&keys],
            )
            .await?;
        if locked.len() != keys.len() {
            return Err(Error::Conflict);
        }
        let guard = self.source.current(Some(revision)).await?;
        self.authorize_lookup_step(&guard.1, service, step)?;
        let mut changes = Vec::new();
        for (row, item) in locked.iter().zip(expected.values()) {
            let actual = LookupRow {
                key: row.try_get(0)?,
                version: row.try_get(1)?,
                revisions: [row.try_get(2)?, row.try_get(6)?],
            };
            if actual != *item {
                return Err(Error::Conflict);
            }
            let tags = self.rebuild_fields(row, service, next)?;
            if tags.iter().any(Option::is_some) {
                changes.push((actual, tags));
            }
        }
        drop(guard);
        let count = changes.iter().flat_map(|(_, tags)| tags).flatten().count();
        if count != 0 {
            self.write_lookup(&tx, changes).await?;
        }
        let guard = self.source.current(Some(revision)).await?;
        self.authorize_lookup_step(&guard.1, service, step)?;
        deadline.dispatch()?;
        self.source.commit(tx).await?;
        drop(guard);
        conn.release();
        Ok(count)
    }

    async fn write_lookup(
        &self,
        tx: &Transaction<'_>,
        changes: Vec<(LookupRow, MissingTags)>,
    ) -> Result<()> {
        let mut keys = vec![];
        let mut versions = vec![];
        let mut r0 = vec![];
        let mut r1 = vec![];
        let mut a = vec![];
        let mut b = vec![];
        for (row, [x, y]) in changes {
            keys.push(row.key);
            versions.push(row.version);
            r0.push(row.revisions[0]);
            r1.push(row.revisions[1]);
            a.push(x);
            b.push(y);
        }
        let prefix = self.lookup_state.active.other().prefix();
        let key = &self.key;
        let sql = format!(
            "UPDATE {} d SET {prefix}tag0=COALESCE(x.a,d.{prefix}tag0),
                {prefix}tag1=COALESCE(x.b,d.{prefix}tag1)
            FROM unnest($1::uuid[],$2::int8[],$3::int8[],$4::int8[],$5::bytea[],$6::bytea[]) x(k,v,r0,r1,a,b)
            WHERE d.{key}=x.k AND d.version=x.v AND d.rev0=x.r0 AND d.rev1=x.r1
            AND (x.a IS NULL OR d.{prefix}tag0 IS NULL) AND (x.b IS NULL OR d.{prefix}tag1 IS NULL)
            RETURNING d.{key},(x.a IS NULL OR d.{prefix}tag0=x.a),(x.b IS NULL OR d.{prefix}tag1=x.b)",
            self.table
        );
        let mut returned = vec![];
        for row in tx
            .query(&sql, &[&keys, &versions, &r0, &r1, &a, &b])
            .await?
        {
            if !row.try_get::<_, bool>(1)? || !row.try_get::<_, bool>(2)? {
                return Err(Error::Protection);
            }
            returned.push(row.try_get::<_, Uuid>(0)?);
        }
        returned.sort_unstable();
        if returned != keys {
            return Err(Error::Conflict);
        }
        Ok(())
    }
}
