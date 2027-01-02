use super::{Installation, Store};
use crate::api::{
    Database, Error, Result,
    capacity::{self, Deadline},
    db::{Lease, Target},
};
use nowui_ir::quote_identifier as quote;
use serde_json::Value;
use std::collections::BTreeMap;
use tokio_postgres::Transaction;
use uuid::Uuid;

const DDL: &str = concat!(
    include_str!("install.sql"),
    "\n",
    include_str!("reporting.sql"),
    "\n",
    include_str!("end.sql")
);

fn render(sql: &str, target: &Target, graph: Uuid, epoch: Uuid) -> String {
    sql.replace("@graph", &graph.to_string())
        .replace("@epoch", &epoch.to_string())
        .replace("@schema", &quote(&target.schema))
        .replace("@writer", &quote(&target.user))
}

impl Installation {
    /// 只由独立初始化进程在空模式调用。宿主须独立保存原件，禁止从候选库重新取得批准。
    pub async fn initialize(database: Database, owner: Database, graph: Uuid) -> Result<Self> {
        if graph.is_nil() {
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
            let epoch = Uuid::new_v4();
            let ddl = render(DDL, &target, graph, epoch);
            tx.batch_execute(&ddl).await?;
            let digest = fingerprint(&tx, &target, graph, epoch).await?;
            deadline.dispatch()?;
            tx.commit().await.map_err(|_| Error::CommitUnknown)?;
            Ok(Self {
                graph,
                epoch,
                digest,
            })
        })
        .await
    }
}

impl<A> Store<A> {
    pub(super) async fn verify(&self, tx: &Transaction<'_>) -> Result<()> {
        // 仅有列权限，按原列取得两表的 ACCESS SHARE，不为显式锁增加表级权限。
        tx.batch_execute(
            "SELECT a.id,r.appointment_id FROM ONLY __nowui_appointment a,
            ONLY __nowui_reporting r LIMIT 0",
        )
        .await?;
        self.target.verify(tx.client()).await?;
        let installation = &self.installation;
        if fingerprint(tx, &self.target, installation.graph, installation.epoch).await?
            != installation.digest
            || self.target.changed()
        {
            return Err(Error::Protection);
        }
        Ok(())
    }
}

async fn fingerprint(
    tx: &Transaction<'_>,
    target: &Target,
    graph: Uuid,
    epoch: Uuid,
) -> Result<String> {
    let tables = &[
        "__nowui_appointment",
        "__nowui_reporting",
        "__nowui_appointment_audit",
    ][..];
    let mut facts = BTreeMap::new();
    for row in tx
        .query(
            include_str!("../catalog.sql"),
            &[&tables, &target.user, &true],
        )
        .await?
    {
        let name: String = row.try_get(0)?;
        let info: Value = row.try_get(1)?;
        let file: u32 = row.try_get(2)?;
        // 两端的外键由数据库内部触发器维护，不允许附带业务触发器。
        if file == 0
            || info["kind"] != "r"
            || info["persistence"] != "p"
            || info["partition"] != false
            || info["policies"] != false
            || info["validated"] != true
            || !info["triggers"].as_array().is_some_and(|triggers| {
                !triggers.is_empty() && triggers.iter().all(|t| t[0] == true && t[1] == "O")
            })
        {
            return Err(Error::Protection);
        }
        facts.insert(name, (file, info));
    }
    if facts.len() != tables.len() {
        return Err(Error::Protection);
    }
    // 只读核对也必须命中原图和安装代次，不靠下一次写入发现错绑。
    let expected = ["$appoint$", "$locks$", "$report$", "$end$"]
        .into_iter()
        .map(|marker| {
            let body = DDL.split(marker).nth(1).ok_or(Error::Plan)?;
            Ok(render(body, target, graph, epoch))
        })
        .collect::<Result<Vec<_>>>()?;
    let rows = tx
        .query(include_str!("permissions.sql"), &[&target.user, &expected])
        .await?;
    if rows.len() != expected.len() {
        return Err(Error::Protection);
    }
    let functions = rows
        .iter()
        .map(|row| row.try_get::<_, Value>(0))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    nowui_ir::digest(&(
        target.observed()?,
        graph.as_bytes(),
        epoch.as_bytes(),
        DDL,
        facts,
        functions,
    ))
    .map_err(|_| Error::Protection)
}
