use super::*;
use serde_json::Value;
use std::collections::BTreeMap;

impl<A: Authority> Worker<A> {
    pub fn bind(
        database: Database,
        scope: Uuid,
        authority: A,
        installation: String,
    ) -> Result<Self> {
        if scope.is_nil() || installation.len() != 64 {
            return Err(Error::Plan);
        }
        let (pool, target) = database.pool()?;
        Ok(Self {
            pool,
            target,
            scope,
            authority,
            installation,
        })
    }

    /// 仅由受信初始化进程显式调用。普通服务启动不会建表。
    pub async fn initialize(database: Database, owner: Database, scope: Uuid) -> Result<String> {
        if scope.is_nil() {
            return Err(Error::Plan);
        }
        Deadline::run(async |deadline| {
            let _permit = capacity::admit(&capacity::process().background, 0)?;
            let (pool, target) = database.pool()?;
            let conn = Lease::acquire(&pool).await?;
            target.verify(conn.shared()).await?;
            conn.release();
            let mut admin = owner.owner(&target).await?;
            let tx = admin.transaction().await?;
            target.verify_owner(tx.client(), owner.user()).await?;
            let role = nowui_ir::quote_identifier(&target.user);
            tx.batch_execute(&include_str!("tables.sql").replace("{role}", &role))
                .await?;
            let id = fingerprint(&tx, &target, scope).await?;
            deadline.dispatch()?;
            tx.commit().await.map_err(|_| Error::CommitUnknown)?;
            Ok(id)
        })
        .await
    }

    pub(super) async fn check(&self, tx: &Transaction<'_>) -> Result<()> {
        tx.batch_execute(
            "LOCK TABLE __nowui_task, __nowui_task_record, __nowui_task_audit IN ACCESS SHARE MODE",
        )
        .await?;
        self.target.verify(tx.client()).await?;
        if fingerprint(tx, &self.target, self.scope).await? != self.installation {
            return Err(Error::Protection);
        }
        Ok(())
    }
}

async fn fingerprint(tx: &Transaction<'_>, target: &Target, scope: Uuid) -> Result<String> {
    let tables = &["__nowui_task", "__nowui_task_record", "__nowui_task_audit"][..];
    let mut facts = BTreeMap::new();
    for r in tx
        .query(
            include_str!("../catalog.sql"),
            &[&tables, &target.user, &true],
        )
        .await?
    {
        let name: String = r.try_get(0)?;
        let info: Value = r.try_get(1)?;
        let file: u32 = r.try_get(2)?;
        if file == 0
            || info["kind"] != "r"
            || info["persistence"] != "p"
            || info["partition"] != false
            || info["policies"] != false
            || info["permissions"][1] != true
            || info["validated"] != true
            || !info["triggers"].is_null()
        {
            return Err(Error::Protection);
        }
        facts.insert(name, (file, info));
    }
    if facts.len() != tables.len() {
        return Err(Error::Protection);
    }
    nowui_ir::digest(&(
        target.observed()?,
        scope.as_bytes(),
        include_str!("tables.sql"),
        facts,
    ))
    .map_err(|_| Error::Protection)
}
