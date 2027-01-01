//! 账本和变更共用一个事务。发布记录只追加，原件与摘要同时保留。
use nowui_compiler::evolution::Ledger;
use nowui_ir::{ApiPlan, quote_identifier};
use tokio_postgres::Transaction;

use crate::{
    Error, Result,
    plan::{Change, Release, Step},
};

pub async fn check_scope(
    tx: &Transaction<'_>,
    plan: &ApiPlan,
    step: &Step,
    receipts: bool,
) -> Result<bool> {
    let tables: Vec<_> = plan.models.iter().map(|m| m.table.as_str()).collect();
    let baseline = matches!(step, Step::Baseline);
    let index_history = !baseline && crate::index::check_pending(tx, step).await?;
    let switching = matches!(
        step,
        Step::Upgrade {
            change: Change::Switch(_),
            ..
        }
    );
    // 只允许专用模式。不能将未装配的表或另一个写入范围当作空库。
    let extra: bool = tx
        .query_one(
            "SELECT EXISTS (
            SELECT FROM pg_catalog.pg_class
            WHERE relnamespace=current_schema()::regnamespace AND relkind NOT IN ('i','I')
              AND relname <> '__nowui_build' AND NOT (relname=ANY($1::text[]))
              AND (NOT $5 OR relname NOT IN ('__nowui_receipts','__nowui_receipt_origin'))
              AND ($2 OR relname <> '__nowui_migrations')
              AND (NOT $3 OR relname <> '__nowui_backfill')
              AND (NOT $4 OR relname <> '__nowui_index_step')
        )",
            &[&tables, &baseline, &switching, &index_history, &receipts],
        )
        .await?
        .try_get(0)?;
    if extra || tables.is_empty() {
        return Err(Error("当前模式包含未核准对象、已有账本或缺少选用模型"));
    }
    let nonempty: Vec<_> = tables
        .iter()
        .map(|name| format!("EXISTS (SELECT FROM ONLY {})", quote_identifier(name)))
        .collect();
    Ok(tx
        .query_one(&format!("SELECT {}", nonempty.join(" OR ")), &[])
        .await?
        .try_get(0)?)
}

pub async fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.batch_execute(
        "CREATE TABLE __nowui_migrations (
             release_id text PRIMARY KEY,
             previous_id text UNIQUE NULLS NOT DISTINCT REFERENCES __nowui_migrations(release_id),
             target_digest text NOT NULL, build_id text NOT NULL, structure_digest text NOT NULL,
             migration_digest text NOT NULL, original bytea NOT NULL,
             transaction_id xid8 NOT NULL DEFAULT pg_current_xact_id(),
             recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
             CHECK (migration_digest = encode(sha256(original),'hex'))
         )",
    )
    .await?;
    check_owner(tx, "__nowui_migrations").await
}

// 部署表已锁定。账本必须为同一所有者的普通表，并且没有对其他角色的授权。
pub async fn check_owner(tx: &Transaction<'_>, table: &'static str) -> Result<()> {
    if !matches!(
        table,
        "__nowui_migrations" | "__nowui_backfill" | "__nowui_index_step"
    ) {
        return Err(Error("不支持的迁移记录表"));
    }
    tx.batch_execute(&format!(
        "LOCK TABLE ONLY {} IN ACCESS EXCLUSIVE MODE",
        quote_identifier(table)
    ))
    .await?;
    let valid: bool = tx.query_one(
        "SELECT c.relowner = n.nspowner AND c.relkind='r' AND c.relpersistence='p'
          AND NOT (c.relispartition OR c.relrowsecurity OR c.relhasrules)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits WHERE inhrelid=c.oid OR inhparent=c.oid)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal)
          AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) a WHERE a.grantee<>c.relowner)
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid=c.oid AND attacl IS NOT NULL)
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname=current_schema() AND c.relname=$1", &[&table]
    ).await?.try_get(0)?;
    if !valid {
        return Err(Error("账本的所有者、对象或访问范围不符"));
    }
    Ok(())
}

pub async fn check_head(tx: &Transaction<'_>, previous: &Ledger) -> Result<()> {
    check_owner(tx, "__nowui_migrations").await?;
    // 不依赖数据库时钟或版本号的字典序判断最后一次发布。
    let confirmed: bool = tx
        .query_one(
            "SELECT release_id=$1 AND target_digest=$2 AND build_id=$3 AND structure_digest=$4
                AND migration_digest=$5 AND migration_digest=encode(sha256(original),'hex')
         FROM __nowui_migrations m
         WHERE NOT EXISTS (SELECT FROM __nowui_migrations successor
                           WHERE successor.previous_id=m.release_id)",
            &[
                &previous.release_id,
                &previous.target_digest,
                &previous.build_id,
                &previous.structure_digest,
                &previous.migration_digest,
            ],
        )
        .await?
        .try_get(0)?;
    if !confirmed {
        return Err(Error("最新账本或已执行原件与上版不符"));
    }
    Ok(())
}

pub async fn append(
    tx: &Transaction<'_>,
    release: &Release,
    previous: Option<&str>,
) -> Result<String> {
    let l = &release.ledger;
    let row = tx.query_one(
        "INSERT INTO __nowui_migrations
           (release_id,previous_id,target_digest,build_id,structure_digest,migration_digest,original)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING transaction_id::text",
        &[&l.release_id, &previous, &l.target_digest, &l.build_id, &l.structure_digest,
          &l.migration_digest, &release.original]
    ).await?;
    Ok(row.try_get(0)?)
}
