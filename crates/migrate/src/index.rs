//! 并发建索引不能和发布账本同事务提交。先登记一次尝试，再按实物独立核准收尾。
use crate::{
    Error, Result, check_report, ledger,
    plan::{Change, Release, Step},
};
use nowui_compiler::evolution::{self, DataState};
use nowui_ir::ApiPlan;
use nowui_runtime::api::{Api, MigrationOwner};
use serde::{Deserialize, Serialize};
use tokio_postgres::Transaction;

const TABLE: &str = "__nowui_index_step";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct IndexBinding {
    application_id: String,
    module_id: String,
    pub model_id: String,
    pub field_id: String,
}

pub struct IndexStep {
    pub binding: IndexBinding,
    evidence_digest: String,
    table: String,
    column: String,
    name: String,
    pub oid: Option<String>,
}

impl IndexBinding {
    pub fn approve(
        self,
        old: &ApiPlan,
        next: &ApiPlan,
        report: &evolution::Evolution<'_>,
        digest: &str,
        evidence_digest: String,
        oid: Option<String>,
    ) -> Result<IndexStep> {
        let mismatch = || Error("须仅追加一个已批准的非空外键普通索引");
        let [change] = report.changes.as_slice() else {
            return Err(mismatch());
        };
        let [proposal] = report.migration.proposals() else {
            return Err(mismatch());
        };
        let addition = evolution::check_index_extension(
            old,
            next,
            &self.application_id,
            &self.module_id,
            &self.model_id,
            &self.field_id,
        )
        .map_err(|_| mismatch())?;
        let location = proposal.after.as_ref().ok_or_else(mismatch)?;
        if change.entity != "model"
            || change.aspect != "indexes"
            || change.id != self.model_id
            || proposal.kind != "indexesChanged"
            || proposal.change_index != 0
            || proposal.requires_rule
            || location.table != addition.model.table
            || location.column.is_some()
            || proposal.before != proposal.after
        {
            return Err(mismatch());
        }
        if let Some(raw) = &oid
            && !raw
                .parse::<u32>()
                .is_ok_and(|n| n != 0 && n.to_string() == *raw)
        {
            return Err(Error("实际索引 OID 须为正整数字符串"));
        }
        Ok(IndexStep {
            binding: self,
            evidence_digest,
            table: addition.model.table.clone(),
            column: addition.field.column.clone(),
            name: format!("__nowui_i_{}", &digest[..48]),
            oid,
        })
    }
}

async fn exists(tx: &Transaction<'_>) -> Result<bool> {
    Ok(tx
        .query_one(
            "SELECT EXISTS (SELECT FROM pg_catalog.pg_class
          WHERE relnamespace=current_schema()::regnamespace AND relname=$1)",
            &[&TABLE],
        )
        .await?
        .try_get(0)?)
}

// 未收尾的尝试阻断后续发布，包括再次运行建索引命令。收尾还要核对同一原件和实物。
pub async fn check_pending(tx: &Transaction<'_>, step: &Step) -> Result<bool> {
    let finishing = matches!(step,
        Step::Upgrade { change: Change::Index(i), .. } if i.oid.is_some()
    );
    if !exists(tx).await? {
        if finishing {
            return Err(Error("未找到本次索引的尝试记录"));
        }
        return Ok(false);
    }
    ledger::check_owner(tx, TABLE).await?;
    let pending: i64 = tx
        .query_one(
            "SELECT count(*) FROM __nowui_index_step WHERE index_oid IS NULL",
            &[],
        )
        .await?
        .try_get(0)?;
    if pending != i64::from(finishing) {
        return Err(Error(
            "当前索引步骤与未完成记录不符，请核实目录和尝试记录，禁止重发",
        ));
    }
    Ok(true)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Attempt<'a> {
    release_id: &'a str,
    migration_digest: &'a str,
    name: &'a str,
    transaction_id: String,
    outcome: &'static str,
}

pub async fn start(
    api: &Api,
    owner: &mut MigrationOwner<'_>,
    release: &Release,
) -> Result<Vec<u8>> {
    let Step::Upgrade {
        change: Change::Index(step),
        evidence,
        ..
    } = &release.step
    else {
        return Err(Error("此命令需要单独批准的索引追加"));
    };
    if step.oid.is_some() {
        return Err(Error("已核准实物时不能再次创建索引"));
    }
    let last = evidence.ledger().ok_or(Error("缺少已发布账本"))?;
    let approved = &release.ledger;
    let (tx, before) = owner
        .verify_locked()
        .await
        .map_err(|_| Error("无法核准建索引前的结构"))?;
    check_report(&before, &approved.target_digest)?;
    let present = ledger::check_scope(&tx, api.plan(), &release.step, false).await?;
    if present != (evidence.data_state() == DataState::Present) {
        return Err(Error("实库存量状态已改变"));
    }
    ledger::check_head(&tx, last).await?;
    if !exists(&tx).await? {
        tx.batch_execute(
            "CREATE TABLE __nowui_index_step(
                release_id text PRIMARY KEY,
                previous_id text NOT NULL UNIQUE REFERENCES __nowui_migrations(release_id),
                binding jsonb NOT NULL,
                original bytea NOT NULL,
                evidence_digest text NOT NULL,
                object_name text NOT NULL UNIQUE,
                table_oid oid NOT NULL,
                position smallint NOT NULL,
                attempt xid8 NOT NULL DEFAULT pg_current_xact_id(),
                index_oid oid,
                completed xid8,
                CHECK ((index_oid IS NULL)=(completed IS NULL))
            )",
        )
        .await?;
        ledger::check_owner(&tx, TABLE).await?;
    }
    let binding = serde_json::to_value(&step.binding).map_err(|_| Error("无法记录索引范围"))?;
    let sql = "INSERT INTO __nowui_index_step
         (release_id,previous_id,binding,original,object_name,table_oid,position,evidence_digest)
         SELECT $1,$2,$3,$4,$5::text,t.oid,a.attnum,$8 FROM pg_catalog.pg_class t
         JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid
         WHERE t.relnamespace=current_schema()::regnamespace AND t.relname=$6
           AND a.attname=$7 AND a.attnum>0 AND NOT a.attisdropped AND a.attnotnull
           AND a.atttypid='pg_catalog.uuid'::regtype
           AND NOT EXISTS(SELECT FROM pg_catalog.pg_class WHERE relnamespace=t.relnamespace AND relname::text=$5::text)
           AND NOT EXISTS(SELECT FROM __nowui_migrations WHERE release_id=$1)
         RETURNING attempt::text";
    let attempted = tx
        .query_opt(
            sql,
            &[
                &approved.release_id,
                &last.release_id,
                &binding,
                &release.original,
                &step.name,
                &step.table,
                &step.column,
                &step.evidence_digest,
            ],
        )
        .await?
        .ok_or(Error("目标列、索引名或发布身份未获确认"))?;
    let transaction_id = attempted.try_get(0)?;
    tx.commit()
        .await
        .map_err(|_| Error("尝试记录提交未知，须核实后再处理"))?;
    // 跨事务始终持有同一会话互斥。DDL 即使没有返回结果，也不得自动重发。
    owner
        .create_index(&step.binding.model_id, &step.binding.field_id, &step.name)
        .await
        .map_err(|_| Error("并发建索引未获确认，请独立核对实际目录，禁止重发"))?;
    serde_json::to_vec(&Attempt {
        release_id: &approved.release_id,
        migration_digest: &approved.migration_digest,
        transaction_id,
        name: &step.name,
        outcome: "created",
    })
    .map_err(|_| Error("请核实索引实物和尝试记录"))
}

impl IndexStep {
    pub async fn confirm(
        &self,
        tx: &Transaction<'_>,
        release: &Release,
        previous: &str,
    ) -> Result<String> {
        let oid = self.oid.as_ref().ok_or(Error("缺少实际核准的索引 OID"))?;
        let binding = serde_json::to_value(&self.binding).map_err(|_| Error("无法核实索引范围"))?;
        // 表和列号来自提交在先的尝试。核物理键、访问方法、排序、有效状态与对象身份。
        let sql = "UPDATE __nowui_index_step s SET index_oid=i.indexrelid, completed=pg_current_xact_id()
             FROM pg_catalog.pg_index i
             JOIN pg_catalog.pg_class x ON x.oid=i.indexrelid
             JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
             JOIN pg_catalog.pg_am am ON am.oid=x.relam
             JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=i.indkey[0]
             JOIN pg_catalog.pg_opclass op ON op.oid=i.indclass[0]
             WHERE s.release_id=$1 AND s.previous_id=$2 AND s.binding=$3 AND s.original=$4
               AND s.object_name=$5 AND s.index_oid IS NULL AND x.oid::text=$6
               AND s.evidence_digest=$9 AND s.attempt<>pg_current_xact_id()
               AND t.oid=s.table_oid AND t.relname=$7 AND a.attname=$8 AND a.attnum=s.position
               AND t.relnamespace=current_schema()::regnamespace AND x.relnamespace=t.relnamespace
               AND x.relname::text=s.object_name AND x.relkind='i' AND x.relpersistence='p'
               AND x.relowner=t.relowner AND NOT x.relispartition AND am.amname='btree'
               AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
               AND NOT (i.indisunique OR i.indisprimary OR i.indisexclusion OR i.indnullsnotdistinct)
               AND i.indnkeyatts=1 AND i.indnatts=1 AND i.indoption[0]=0
               AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indcollation[0]=a.attcollation
               AND op.opcdefault AND op.opcnamespace='pg_catalog'::regnamespace
               AND op.opcintype=a.atttypid AND op.opcmethod=x.relam
             RETURNING s.attempt::text";
        let row = tx
            .query_opt(
                sql,
                &[
                    &release.ledger.release_id,
                    &previous,
                    &binding,
                    &release.original,
                    &self.name,
                    oid,
                    &self.table,
                    &self.column,
                    &self.evidence_digest,
                ],
            )
            .await?
            .ok_or(Error("索引实物与原尝试、核准对象或定义不符"))?;
        Ok(row.try_get(0)?)
    }
}
