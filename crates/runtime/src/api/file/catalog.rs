use super::super::{
    Database,
    db::{Lease, Target},
};
use super::*;
use deadpool_postgres::Pool;
use std::collections::BTreeMap;
use tokio_postgres::Transaction;

const DDL: &str = include_str!("tables.sql");

pub(super) struct Catalog {
    pub(super) pool: Pool,
    target: Arc<Target>,
    installation: String,
}

async fn fingerprint(tx: &Transaction<'_>, target: &Target, local: &Local) -> Result<String> {
    let tables = vec!["__nowui_file", "__nowui_file_ref"];
    let mut facts = BTreeMap::new();
    for row in tx
        .query(
            include_str!("../catalog.sql"),
            &[&tables, &target.user, &true],
        )
        .await?
    {
        let name: String = row.try_get(0)?;
        let facts_json: serde_json::Value = row.try_get(1)?;
        let file: u32 = row.try_get(2)?;
        if file == 0
            || facts_json["kind"] != "r"
            || facts_json["persistence"] != "p"
            || facts_json["partition"] != false
            || facts_json["policies"] != false
            || facts_json["permissions"][1] != true
            || facts_json["validated"] != true
            || !facts_json["triggers"].is_null()
        {
            return Err(Error::Protection);
        }
        facts.insert(name, (file, facts_json));
    }
    if facts.len() != tables.len() {
        return Err(Error::Protection);
    }
    nowui_ir::digest(&(
        target.observed()?,
        local.scope.as_bytes(),
        local.binding.as_bytes(),
        local.identity,
        DDL,
        facts,
    ))
    .map_err(|_| Error::Protection)
}

impl Catalog {
    pub(super) async fn initialize(db: Database, owner: Database, local: &Local) -> Result<String> {
        Deadline::run(async |deadline| {
            let _permit = capacity::admit(&capacity::process().background, 0)?;
            let (pool, target) = db.pool()?;
            let conn = Lease::acquire(&pool).await?;
            target.verify(conn.shared()).await?;
            conn.release();
            let mut admin = owner.owner(&target).await?;
            let tx = admin.transaction().await?;
            target.verify_owner(tx.client(), owner.user()).await?;
            tx.batch_execute(&DDL.replace("{role}", &nowui_ir::quote_identifier(&target.user)))
                .await?;
            let id = fingerprint(&tx, &target, local).await?;
            deadline.dispatch()?;
            tx.commit().await.map_err(|_| Error::CommitUnknown)?;
            Ok(id)
        })
        .await
    }

    pub(super) fn bind(db: Database, installation: String) -> Result<Self> {
        if installation.len() != 64 {
            return Err(Error::Plan);
        }
        let (pool, target) = db.pool()?;
        Ok(Self {
            pool,
            target,
            installation,
        })
    }

    pub(super) async fn verify(&self, tx: &Transaction<'_>, local: &Local) -> Result<()> {
        tx.batch_execute("LOCK TABLE __nowui_file,__nowui_file_ref IN ACCESS SHARE MODE")
            .await?;
        self.target.verify(tx.client()).await?;
        if fingerprint(tx, &self.target, local).await? != self.installation {
            return Err(Error::Protection);
        }
        Ok(())
    }

    pub(super) async fn run<A: Authority, T>(
        &self,
        local: &Local,
        g: &Guard<A>,
        deadline: &mut Deadline,
        write: bool,
        work: impl AsyncFnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        g.admit()?;
        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn
            .client()
            .build_transaction()
            .read_only(!write)
            .start()
            .await?;
        self.verify(&tx, local).await?;
        g.check()?;
        let output = work(&tx).await?;
        g.check()?;
        if write {
            deadline.dispatch()?;
        }
        tx.commit().await.map_err(|_| {
            if write {
                Error::CommitUnknown
            } else {
                Error::Database
            }
        })?;
        conn.release();
        g.check()?;
        Ok(output)
    }
}

pub(super) async fn state(
    tx: &Transaction<'_>,
    local: &Local,
    u: &Upload,
    lock: bool,
) -> Result<State> {
    let sql = if lock {
        "SELECT state FROM __nowui_file WHERE version=$1 AND manifest=$2 AND upload=$3 AND original=$4 AND length=$5 FOR UPDATE"
    } else {
        "SELECT state FROM __nowui_file WHERE version=$1 AND manifest=$2 AND upload=$3 AND original=$4 AND length=$5"
    };
    let Some(row) = tx
        .query_opt(
            sql,
            &[
                &u.source.version,
                &u.fingerprint(local.scope)?,
                &u.id,
                &u.source.file,
                &(u.source.length as i64),
            ],
        )
        .await?
    else {
        return Err(Error::Conflict);
    };
    match row.try_get(0)? {
        "uploading" => Ok(State::Uploading),
        "ready" => Ok(State::Ready),
        "retiring" => Ok(State::Retiring),
        "removing" => Ok(State::Removing),
        "removed" => Ok(State::Removed),
        _ => Err(Error::Protection),
    }
}
