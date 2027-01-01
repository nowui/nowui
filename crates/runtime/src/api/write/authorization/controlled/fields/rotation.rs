//! 内容轮换只替换已核对的封装。整段期间查找代次和唯一约束都不变。
use super::*;
use crate::api::capacity;
use std::collections::BTreeMap;

type Replacements = [Vec<Option<Vec<u8>>>; 2];

impl<A: FieldAuthority, K: security::Authority> Store<'_, A, K> {
    fn field_scope(&self) -> Scope {
        Scope {
            environment: self.read.scope.environment,
            domain: self.read.scope.domain,
            purpose: Purpose::Field,
        }
    }

    fn authorize_rotation(
        &self,
        a: &A,
        service: Uuid,
        previous: Uuid,
        step: RotationStep,
    ) -> Result<()> {
        if service.is_nil() || !a.allows_rotation(self.writer.root, service, previous, step) {
            return Err(Error::Forbidden);
        }
        if self.target.changed() {
            return Err(Error::Protection);
        }
        Ok(())
    }

    /// 独占装配切换新写。旧代仅供原有数据在获准用途下读取。
    pub async fn begin_rotation(&mut self, service: Uuid, previous: Uuid) -> Result<Uuid> {
        let _permit = capacity::admit(&capacity::process().background, 0)?;
        capacity::read(self.begin_rotation_once(service, previous)).await
    }

    async fn begin_rotation_once(&mut self, service: Uuid, previous: Uuid) -> Result<Uuid> {
        if self.rotation.is_some() || self.lookup_state.dual().is_some() {
            return Err(Error::Conflict);
        }
        let guard = self.source.current(None).await?;
        self.authorize_rotation(&guard.1, service, previous, RotationStep::Activate)?;
        let current = protection(self.keys.activate(self.field_scope(), Some(previous)))?;
        self.rotation = Some((previous, current));
        Ok(current)
    }

    /// 以业务键和读到的行版本为条件。任何一行已改版都须重读，成功返回实际替换的字段数。
    pub async fn rotate_batch(
        &self,
        service: Uuid,
        current: Uuid,
        rows: &[(Uuid, i64)],
    ) -> Result<usize> {
        let _permit =
            capacity::admit(&capacity::process().background, std::mem::size_of_val(rows))?;
        capacity::Deadline::run(async |deadline| {
            self.rotate_batch_once(service, current, rows, deadline)
                .await
        })
        .await
    }

    async fn rotate_batch_once(
        &self,
        service: Uuid,
        current: Uuid,
        rows: &[(Uuid, i64)],
        deadline: &mut capacity::Deadline,
    ) -> Result<usize> {
        if rows.len() > crate::api::input::MAX_ITEMS {
            return Err(Error::Limit);
        }
        let versions: BTreeMap<_, _> = rows.iter().copied().collect();
        if rows.is_empty()
            || versions.len() != rows.len()
            || rows.iter().any(|(k, v)| k.is_nil() || *v <= 0)
        {
            return Err(Error::Input);
        }
        let rotation = self
            .rotation
            .filter(|r| r.1 == current)
            .ok_or(Error::Protection)?;
        let step = RotationStep::Replace(current);
        let initial = self.source.current(None).await?;
        self.authorize_rotation(&initial.1, service, rotation.0, step)?;
        let revision = initial.0;
        drop(initial);

        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn.client().transaction().await?;
        self.check(&tx).await?;
        let t = &self.table;
        let k = &self.key;
        let keys: Vec<_> = versions.keys().copied().collect();
        let prefix = self.lookup_state.active().prefix();
        let locked = tx
            .query(
                &format!(
                    "SELECT {k},version,rev0,data0,{prefix}tag0,rev1,data1,{prefix}tag1 FROM {t}
                     WHERE {k}=ANY($1) ORDER BY {k} FOR UPDATE"
                ),
                &[&keys],
            )
            .await?;
        if locked.len() != keys.len() {
            return Err(Error::Conflict);
        }
        let guard = self.source.current(Some(revision)).await?;
        self.authorize_rotation(&guard.1, service, rotation.0, step)?;
        let (replaced, data) = self.replacements(service, rotation, &locked, &versions)?;
        drop(guard);
        if replaced != 0 {
            let expected: Vec<_> = versions.values().copied().collect();
            let changed = tx
                .execute(
                    &format!(
                        "UPDATE {t} t SET data0=COALESCE(s.a,t.data0),data1=COALESCE(s.b,t.data1)
                         FROM unnest($1::uuid[],$2::int8[],$3::bytea[],$4::bytea[]) s(id,v,a,b)
                         WHERE t.{k}=s.id AND t.version=s.v AND (s.a IS NOT NULL OR s.b IS NOT NULL)"
                    ),
                    &[&keys, &expected, &data[0], &data[1]],
                )
                .await?;
            let expected_rows = data[0]
                .iter()
                .zip(&data[1])
                .filter(|(a, b)| a.is_some() || b.is_some())
                .count();
            if changed != expected_rows as u64 {
                return Err(Error::Conflict);
            }
        }
        let guard = self.source.current(Some(revision)).await?;
        self.authorize_rotation(&guard.1, service, rotation.0, step)?;
        deadline.dispatch()?;
        self.source.commit(tx).await?;
        drop(guard);
        conn.release();
        Ok(replaced)
    }

    // 按锁定的行和各列原修订核验。None 保留已有封装，包含显式空值的新封装仍为 Some。
    fn replacements(
        &self,
        service: Uuid,
        rotation: (Uuid, Uuid),
        locked: &[tokio_postgres::Row],
        versions: &BTreeMap<Uuid, i64>,
    ) -> Result<(usize, Replacements)> {
        let mut data = [vec![], vec![]];
        let mut replaced = 0;
        for (row, (&key, &version)) in locked.iter().zip(versions) {
            if row.try_get::<_, Uuid>(0)? != key || row.try_get::<_, i64>(1)? != version {
                return Err(Error::Conflict);
            }
            for (i, column) in self.columns.iter().enumerate() {
                let offset = 2 + i * 3;
                let field_version = field_revision(row.try_get(offset)?)?;
                let original = protection(column.lookup.restore(
                    key,
                    field_version,
                    row.try_get(offset + 1)?,
                ))?;
                let bytes = protection(column.lookup.reprotect(
                    self.keys,
                    service,
                    &original,
                    rotation,
                    (self.generation, row.try_get(offset + 2)?),
                ))?;
                replaced += usize::from(bytes.is_some());
                data[i].push(bytes);
            }
        }
        Ok((replaced, data))
    }

    /// 独占装配，核清两列库存并单独核准撤旧。只撤销本进程的使用资格，保留材料。
    pub async fn finish_rotation(&mut self, service: Uuid, current: Uuid) -> Result<()> {
        let _permit = capacity::admit(&capacity::process().background, 0)?;
        capacity::read(self.finish_rotation_once(service, current)).await
    }

    async fn finish_rotation_once(&mut self, service: Uuid, current: Uuid) -> Result<()> {
        let (previous, _) = self
            .rotation
            .filter(|r| r.1 == current)
            .ok_or(Error::Protection)?;
        let step = RotationStep::Revoke(current);
        let initial = self.source.current(None).await?;
        self.authorize_rotation(&initial.1, service, previous, step)?;
        let revision = initial.0;
        drop(initial);
        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn.client().transaction().await?;
        self.check(&tx).await?;
        let pending: bool = tx.query_one(&format!(
            "SELECT EXISTS(SELECT FROM {} WHERE substr(data0,1,16)<>$1 OR substr(data1,1,16)<>$1)", self.table),
            &[&current.as_bytes().as_slice()]).await?.try_get(0)?;
        tx.commit().await?;
        conn.release();
        if pending {
            return Err(Error::Conflict);
        }
        let guard = self.source.current(Some(revision)).await?;
        self.authorize_rotation(&guard.1, service, previous, step)?;
        protection(self.keys.revoke(self.field_scope(), previous))?;
        self.rotation = None;
        Ok(())
    }
}
