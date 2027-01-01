use super::*;
use crate::security::fields::Item;
use serde_json::Value;
use std::num::NonZeroU64;
use tokio_postgres::Transaction;

impl<A: Authority, K: security::Authority> Store<'_, A, K> {
    pub(super) async fn install(
        &self,
        owner: Database,
        (issuer, seed): (Uuid, &[Seed<'_>]),
    ) -> Result<String> {
        if seed.is_empty() || seed.len() > 100 || issuer.is_nil() {
            return Err(Error::Input);
        }
        let check = Lease::acquire(&self.pool).await?;
        self.target.verify(check.shared()).await?;
        check.release();
        let mut client = owner.owner(&self.target).await?;
        let tx = client.transaction().await?;
        self.target.verify_owner(tx.client(), owner.user()).await?;
        let t = &self.table;
        let key = &self.key;
        // 物理槽按声明的唯一角色分配，不能随筛选顺序改变。仅第一列参与唯一性。
        let mut columns = String::new();
        for (i, column) in self.columns.iter().enumerate() {
            let n = column.field.max_length.ok_or(Error::Plan)? * 4 + 45;
            columns.push_str(&format!(
                ",data{i} bytea NOT NULL CHECK(octet_length(data{i}) BETWEEN 45 AND {n}),
                tag{i} bytea NOT NULL CHECK(octet_length(tag{i})=32),
                rev{i} bigint NOT NULL CHECK(rev{i} BETWEEN 1 AND version)"
            ));
        }
        let role = quote(&self.target.user);
        tx.batch_execute(&format!("CREATE TABLE {t}(
            {key} uuid PRIMARY KEY,version bigint NOT NULL CHECK(version>0),
            created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
            {columns},UNIQUE(tag0));
            GRANT SELECT, UPDATE(data0,tag0,rev0,data1,tag1,rev1,version,updated_at) ON {t} TO {role}")).await?;
        let mut ids = Vec::new();
        let mut data = [vec![], vec![]];
        let mut tags = [vec![], vec![]];
        for (index, s) in seed.iter().enumerate() {
            ids.push(s.key);
            for (i, value) in [Some(s.unique), s.nullable].into_iter().enumerate() {
                let row = protection(self.columns[i].lookup.index(
                    self.keys,
                    issuer,
                    Item {
                        index,
                        object: s.key,
                        version: NonZeroU64::MIN,
                        value,
                    },
                ))?;
                let (bytes, tag) = protection(row.value.stored(self.generation))?;
                data[i].push(bytes);
                tags[i].push(tag);
            }
        }
        let inserted=tx.execute(&format!("INSERT INTO {t} ({key},version,created_at,updated_at,data0,tag0,rev0,data1,tag1,rev1)
            SELECT k,1,CURRENT_TIMESTAMP(6),CURRENT_TIMESTAMP(6),a,b,1,c,d,1 FROM
            unnest($1::uuid[],$2::bytea[],$3::bytea[],$4::bytea[],$5::bytea[]) AS s(k,a,b,c,d)"),
            &[&ids,&data[0],&tags[0],&data[1],&tags[1]]).await?;
        if inserted != ids.len() as u64 {
            return Err(Error::Database);
        }
        let stamp = self.stamp(&tx).await?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        Ok(stamp)
    }

    async fn stamp(&self, tx: &Transaction<'_>) -> Result<String> {
        let name = &self.page.model.table;
        let row = tx
            .query_one(
                include_str!("../../../../catalog.sql"),
                &[&vec![name.as_str()], &self.target.user, &true],
            )
            .await?;
        let facts: Value = row.try_get(1)?;
        if facts["uniqueKeys"] != serde_json::json!([["tag0"]])
            || facts["partition"] != false
            || facts["policies"] != false
            || facts["validated"] != true
            || !facts["triggers"].is_null()
            || facts["permissions"][1] != true
        {
            return Err(Error::Protection);
        }
        nowui_ir::digest(&facts).map_err(|_| Error::Protection)
    }

    // 先取得表锁，再比较同一安装事务记录的目录，任何变化均暂停。
    pub(super) async fn check(&self, tx: &Transaction<'_>) -> Result<()> {
        tx.batch_execute(&format!("LOCK TABLE {} IN ACCESS SHARE MODE", self.table))
            .await?;
        self.target.verify(tx.client()).await?;
        if self.stamp(tx).await? != self.catalog {
            return Err(Error::Protection);
        }
        Ok(())
    }
}
