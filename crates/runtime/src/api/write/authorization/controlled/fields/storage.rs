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
        let dual = self.lookup_state.rotatable();
        let required = if dual { "" } else { "NOT NULL" };
        for (i, column) in self.columns.iter().enumerate() {
            let n = column.field.max_length.ok_or(Error::Plan)? * 4 + 45;
            columns.push_str(&format!(
                ",data{i} bytea NOT NULL CHECK(octet_length(data{i}) BETWEEN 45 AND {n}),
                tag{i} bytea {required} CHECK(octet_length(tag{i})=32),
                rev{i} bigint NOT NULL CHECK(rev{i} BETWEEN 1 AND version)"
            ));
            if dual {
                columns.push_str(&format!(
                    ",next_tag{i} bytea CHECK(octet_length(next_tag{i})=32),
                CHECK(tag{i} IS NOT NULL OR next_tag{i} IS NOT NULL)"
                ));
            }
        }
        let (unique, grants) = if dual {
            (",UNIQUE(next_tag0)", ",next_tag0,next_tag1")
        } else {
            ("", "")
        };
        let role = quote(&self.target.user);
        tx.batch_execute(&format!("CREATE TABLE {t}(
            {key} uuid PRIMARY KEY,version bigint NOT NULL CHECK(version>0),
            created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
            {columns},UNIQUE(tag0){unique});
            GRANT SELECT, UPDATE(data0,tag0,rev0,data1,tag1,rev1,version,updated_at{grants}) ON {t} TO {role}")).await?;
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
                // index 只用现行代，stored 再与批准代核对，不接受历史代初始化。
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
        let mut facts: Value = row.try_get(1)?;
        // 通用目录只将非空列认作完整唯一键。备用槽未覆盖时允许 SQL NULL，
        // 因而单独核两个立即生效的物理唯一约束，并固定各自的对象身份。
        if self.lookup_state.rotatable() {
            let slots = tx
                .query(include_str!("lookup_constraints.sql"), &[&name])
                .await?;
            if slots.len() != 2 || facts["indexes"].as_array().map(Vec::len) != Some(3) {
                return Err(Error::Protection);
            }
            for row in slots {
                let name: String = row.try_get(0)?;
                if !matches!(name.as_str(), "tag0" | "next_tag0")
                    || facts["slots"].get(&name).is_some()
                {
                    return Err(Error::Protection);
                }
                facts["slots"][&name] = row.try_get::<_, Value>(1)?;
            }
        } else if facts["uniqueKeys"] != serde_json::json!([["tag0"]]) {
            return Err(Error::Protection);
        }
        if facts["partition"] != false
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
