//! 每次调用只处理一批。事务同时提交新增列和原项范围，失败时两者都不推进。
use std::process::ExitCode;

use nowui_compiler::evolution::Ledger;
use nowui_ir::{ApiPlan, FieldKind, quote_identifier as quote};
use nowui_runtime::api::{Api, Database};
use serde::Serialize;
use tokio_postgres::Transaction;

use crate::{
    Error, Result, check_report, ledger, output,
    plan::{Change, Release, Step, TextCopy},
};

const TABLE: &str = "__nowui_backfill";

fn binding(copy: &TextCopy) -> Result<serde_json::Value> {
    serde_json::to_value(copy).map_err(|_| Error("不能核对回填范围"))
}

pub async fn initialize(tx: &Transaction<'_>, release: &Ledger, copy: &TextCopy) -> Result<()> {
    tx.batch_execute(
        "CREATE TABLE __nowui_backfill (
           batch_no bigint PRIMARY KEY CHECK (batch_no>=0),
           release_id text NOT NULL REFERENCES __nowui_migrations(release_id),
           binding jsonb NOT NULL,
           transaction_id xid8 NOT NULL DEFAULT pg_current_xact_id(),
           snapshot text NOT NULL,
           through_key uuid,
           keys text[] NOT NULL, versions bigint[] NOT NULL,
           CHECK (cardinality(keys)=cardinality(versions)),
           CHECK (CASE WHEN batch_no=0 THEN through_key IS NULL AND cardinality(keys)=0
                  ELSE through_key IS NOT NULL AND cardinality(keys) BETWEEN 1 AND 100 END)
         )",
    )
    .await?;
    ledger::check_owner(tx, TABLE).await?;
    tx.execute(
        "INSERT INTO __nowui_backfill
        (batch_no, release_id, binding, snapshot, keys, versions)
        VALUES (0,$1,$2,pg_current_snapshot()::text,'{}','{}')",
        &[&release.release_id, &binding(copy)?],
    )
    .await?;
    Ok(())
}

struct Cursor {
    number: i64,
    through: Option<String>,
}

async fn resume(tx: &Transaction<'_>, release: &Ledger, copy: &TextCopy) -> Result<Cursor> {
    ledger::check_owner(tx, TABLE).await?;
    // 第零批与扩列必须属于同一发布、同一事务。批次之间只取已提交的进度。
    let row = tx
        .query_opt(
            "SELECT b.batch_no, b.through_key::text FROM __nowui_backfill b
         JOIN __nowui_backfill origin USING (release_id, binding)
         JOIN __nowui_migrations m USING (release_id)
         WHERE origin.batch_no=0 AND origin.transaction_id=m.transaction_id
           AND b.release_id=$1 AND b.binding=$2
           AND b.batch_no=(SELECT max(batch_no) FROM __nowui_backfill)",
            &[&release.release_id, &binding(copy)?],
        )
        .await?
        .ok_or(Error("回填批准或进度与扩列事务不一致"))?;
    Ok(Cursor {
        number: row.try_get(0)?,
        through: row.try_get(1)?,
    })
}

/// 独占部署事务已锁定原表并核准上版账本。切换前重新核实当前快照，不借用早先的核对结果。
pub async fn check_switch(
    tx: &Transaction<'_>,
    plan: &ApiPlan,
    expansion: &Ledger,
    copy: &TextCopy,
) -> Result<()> {
    let cursor = resume(tx, expansion, copy).await?;
    let columns = Columns::resolve(plan, copy)?;
    if !columns
        .select(tx, &cursor.through, 1)
        .await?
        .keys
        .is_empty()
    {
        return Err(Error("仍有未回填或已发生变化的行，不能切换"));
    }
    Ok(())
}

struct Columns {
    table: String,
    key: String,
    version: String,
    source: String,
    target: String,
}

impl Columns {
    // 上版与目标的声明和复制批准已由 check_text_extension 核对。
    fn resolve(plan: &ApiPlan, copy: &TextCopy) -> Result<Self> {
        let model = plan
            .models
            .iter()
            .find(|m| m.id == copy.model_id && m.module_id == copy.module_id)
            .ok_or(Error("缺少回填模型"))?;
        let fields = &model.fields;
        let column = |kind| {
            fields
                .iter()
                .find(|f| f.kind == kind)
                .map(|f| quote(&f.column))
                .ok_or(Error("缺少主键或版本列"))
        };
        let text = |id: &str| {
            fields
                .iter()
                .find(|f| f.id == id && f.kind == FieldKind::Text)
                .map(|f| quote(&f.column))
                .ok_or(Error("缺少回填列"))
        };
        Ok(Self {
            table: quote(&model.table),
            key: column(FieldKind::PrimaryKey)?,
            version: column(FieldKind::Version)?,
            source: text(&copy.source_field_id)?,
            target: text(&copy.target_field_id)?,
        })
    }
}

struct Selection {
    keys: Vec<String>,
    versions: Vec<i64>,
    transaction_id: String,
    snapshot: String,
}

impl Columns {
    async fn select(
        &self,
        tx: &Transaction<'_>,
        through: &Option<String>,
        limit: i32,
    ) -> Result<Selection> {
        let Self {
            table,
            key,
            version,
            source,
            target,
        } = self;
        // 先按主键前进。到达末端后，以同一快照找出并发插入、版本改变或值不一致的记录。
        // 原列为空也须有已提交的同键、同版本记录。
        let forward = format!(
            "SELECT {key} AS k, {version} AS v FROM ONLY {table}
             WHERE $2::text IS NULL OR {key}>$2::text::uuid ORDER BY {key} LIMIT $1::int"
        );
        let select = |query: &str| {
            format!(
                "SELECT pg_current_xact_id()::text, pg_current_snapshot()::text,
                        COALESCE(array_agg(k::text ORDER BY k),'{{}}'),
                        COALESCE(array_agg(v ORDER BY k),'{{}}')
                 FROM ({query}) chosen"
            )
        };
        let read = |row: tokio_postgres::Row| -> Result<Selection> {
            Ok(Selection {
                keys: row.try_get(2)?,
                versions: row.try_get(3)?,
                transaction_id: row.try_get(0)?,
                snapshot: row.try_get(1)?,
            })
        };
        let batch = read(tx.query_one(&select(&forward), &[&limit, through]).await?)?;
        if !batch.keys.is_empty() {
            return Ok(batch);
        }
        let reconcile = format!(
            "SELECT t.{key} AS k, t.{version} AS v FROM ONLY {table} t
             LEFT JOIN (
                SELECT DISTINCT p.k::uuid AS k,p.v FROM __nowui_backfill b
                CROSS JOIN LATERAL unnest(b.keys, b.versions) AS p(k,v)
             ) done ON done.k=t.{key} AND done.v=t.{version}
             WHERE done.k IS NULL OR t.{source} IS DISTINCT FROM t.{target}
             ORDER BY t.{key} LIMIT $1::int"
        );
        read(tx.query_one(&select(&reconcile), &[&limit]).await?)
    }

    async fn write(&self, tx: &Transaction<'_>, selected: &Selection) -> Result<Vec<i64>> {
        let Self {
            table,
            key,
            version,
            source,
            target,
        } = self;
        // 仅写尚未接入业务的新列。并发更新后 PostgreSQL 会按旧版本重新检查该行。
        let sql = format!(
            "UPDATE ONLY {table} r SET {target}=r.{source}
             FROM unnest($1::text[],$2::bigint[]) WITH ORDINALITY AS x(k,v,i)
             WHERE r.{key}=x.k::uuid AND r.{version}=x.v
             RETURNING x.i-1"
        );
        let mut hits = tx
            .query(&sql, &[&selected.keys, &selected.versions])
            .await?
            .iter()
            .map(|row| row.try_get(0))
            .collect::<std::result::Result<Vec<i64>, _>>()?;
        hits.sort_unstable();
        Ok(hits)
    }
}

async fn advance(tx: &Transaction<'_>, cursor: &Cursor, batch: &Selection) -> Result<()> {
    let last = batch.keys.last().ok_or(Error("无原项，不能推进回填进度"))?;
    let inserted = tx
        .execute(
            "INSERT INTO __nowui_backfill
           (batch_no, release_id, binding, snapshot, through_key, keys, versions)
         SELECT batch_no+1, release_id, binding, $2, greatest(through_key,$3::text::uuid), $4, $5
         FROM __nowui_backfill WHERE batch_no=$1",
            &[
                &cursor.number,
                &batch.snapshot,
                last,
                &batch.keys,
                &batch.versions,
            ],
        )
        .await?;
    if inserted != 1 {
        return Err(Error("无法确认批次进度"));
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Record<'a> {
    #[serde(flatten)]
    release: &'a Ledger,
    #[serde(flatten)]
    copy: &'a TextCopy,
    transaction_id: &'a str,
    snapshot: &'a str,
    keys: &'a [String],
    versions: Vec<String>,
    matched_indexes: Vec<i64>,
    outcome: &'static str,
}

pub async fn run(database: Database, owner: Database, release: &Release) -> Result<ExitCode> {
    let Step::Upgrade {
        next,
        change: Change::Extend(copy),
        ..
    } = &release.step
    else {
        return Err(Error("回填须使用已批准的扩列原件"));
    };
    let ledger = &release.ledger;
    let columns = Columns::resolve(next, copy)?;
    let api = Api::new((**next).clone(), database, vec![], None)
        .map_err(|_| Error("无法核准扩列部署"))?;
    let mut connection = api
        .migration_owner(&owner, &ledger.target_digest)
        .await
        .map_err(|_| Error("目标库或独立所有者未通过核对"))?;
    let (tx, report) = connection
        .verify_batch()
        .await
        .map_err(|_| Error("无法核实回填目标"))?;
    check_report(&report, &ledger.target_digest)?;
    ledger::check_head(&tx, ledger).await?;
    let cursor = resume(&tx, ledger, copy).await?;
    let batch = columns
        .select(&tx, &cursor.through, copy.batch_size)
        .await?;
    let mut matched_indexes = Vec::new();
    let outcome = if batch.keys.is_empty() {
        tx.commit().await?;
        "verified"
    } else {
        matched_indexes = columns.write(&tx, &batch).await?;
        if matched_indexes.len() != batch.keys.len() {
            tx.rollback()
                .await
                .map_err(|_| Error("回滚未获确认，请核实数据库与回填进度"))?;
            "rolledBack"
        } else {
            advance(&tx, &cursor, &batch).await?;
            tx.commit()
                .await
                .map_err(|_| Error("提交结果未知，请核对批次记录，禁止重试"))?;
            "committed"
        }
    };
    let record = Record {
        release: ledger,
        copy,
        transaction_id: &batch.transaction_id,
        snapshot: &batch.snapshot,
        keys: &batch.keys,
        versions: batch.versions.iter().map(i64::to_string).collect(),
        matched_indexes,
        outcome,
    };
    let status = if outcome == "rolledBack" {
        ExitCode::from(3)
    } else {
        ExitCode::SUCCESS
    };
    output(
        &serde_json::to_vec(&record).map_err(|_| Error("输出失败，请核实批次记录"))?,
        status,
    )
}
