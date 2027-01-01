//! 独立的隔离迁移入口。业务进程不接收迁移授权文件。
mod batch;
mod index;
mod ledger;
mod plan;

use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::process::ExitCode;

use nowui_compiler::evolution::{DataState, Ledger};
use nowui_ir::{ApiPlan, quote_identifier as quote};
use nowui_runtime::api::{Api, Database, Report};
use serde::{Deserialize, Serialize};
use tokio_postgres::Transaction;

use plan::{Approval, Change, Release, Step, TextCopy};

#[derive(Debug)]
struct Error(&'static str);
type Result<T> = std::result::Result<T, Error>;

impl From<tokio_postgres::Error> for Error {
    fn from(_: tokio_postgres::Error) -> Self {
        Error("数据库操作失败，请核实事务结果与最新账本")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    #[serde(default)]
    capacity: nowui_runtime::api::CapacityLimits,
    database: Database,
    owner: Database,
    approval: Approval,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Record<'a> {
    ledger: &'a Ledger,
    #[serde(skip_serializing_if = "Option::is_none")]
    copy: Option<&'a TextCopy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    switch: Option<&'a TextCopy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    index: Option<&'a index::IndexBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    index_oid: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt_transaction_id: Option<String>,
    previous_release_id: Option<&'a str>,
    transaction_id: String,
    verification_id: &'a str,
    checked_at: &'a str,
    snapshot: &'a str,
    outcome: &'static str,
}

fn load(path: &OsString, private: bool) -> Result<Vec<u8>> {
    let file = File::open(path).map_err(|_| Error("无法打开输入文件"))?;
    let metadata = file.metadata().map_err(|_| Error("无法确认输入文件属性"))?;
    if !metadata.is_file() || private && metadata.permissions().mode() & 0o077 != 0 {
        return Err(Error("输入须为普通文件，配置只能由当前用户访问"));
    }
    let mut bytes = Vec::new();
    const LIMIT: u64 = 16 * 1024 * 1024;
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Error("读取输入失败"))?;
    if bytes.len() as u64 > LIMIT {
        return Err(Error("输入超出 16 MiB"));
    }
    Ok(bytes)
}

fn read_plan(raw: &[u8]) -> Result<ApiPlan> {
    let plan = nowui_compiler::read_plan(raw).map_err(|_| Error("计划未通过编译器重读核对"))?;
    if plan.requires_protection() {
        return Err(Error("普通迁移不能处理受保护数据或认证命令"));
    }
    if plan.has_access_exceptions() {
        return Err(Error(
            "根操作访问例外须由受信宿主独立核准，不能随普通迁移生效",
        ));
    }
    Ok(plan)
}

fn input(args: &[OsString]) -> Result<(Database, Database, ApiPlan, Release)> {
    let load_settings = |file| {
        let settings = serde_json::from_slice::<Settings>(&load(file, true)?)
            .map_err(|_| Error("独立迁移配置无效"))?;
        settings
            .capacity
            .install()
            .map_err(|_| Error("容量配置无效"))?;
        Ok::<_, Error>(settings)
    };
    match args {
        [mode, settings, plan] if mode == "baseline" => {
            let settings = load_settings(settings)?;
            let bytes = load(plan, false)?;
            let old = read_plan(&bytes)?;
            let release = settings.approval.baseline(&old, bytes)?;
            Ok((settings.database, settings.owner, old, release))
        }
        [mode, settings, old, next, evidence, original]
            if mode == "apply" || mode == "backfill" || mode == "index" =>
        {
            let settings = load_settings(settings)?;
            let old = read_plan(&load(old, false)?)?;
            let next = read_plan(&load(next, false)?)?;
            let release = settings.approval.upgrade(
                &old,
                next,
                &load(evidence, false)?,
                load(original, false)?,
            )?;
            Ok((settings.database, settings.owner, old, release))
        }
        _ => Err(Error(
            "用法为 nowui-migrate baseline <配置> <初始计划> 或 nowui-migrate apply|backfill|index <配置> <上版计划> <目标计划> <核对资料> <差异原件>",
        )),
    }
}

fn check_report(report: &Report, target: &str) -> Result<()> {
    if report.target_digest() != target || report.index_cost_changed() {
        return Err(Error("目标已变更或普通索引仍需成本复核"));
    }
    Ok(())
}

async fn apply(
    api: &Api,
    tx: &Transaction<'_>,
    before: Report,
    release: &Release,
) -> Result<Vec<u8>> {
    let index = match &release.step {
        Step::Upgrade {
            change: Change::Index(step),
            ..
        } => {
            if before.target_digest() != release.ledger.target_digest
                || !before.index_cost_changed()
            {
                return Err(Error("目标库不符或未见本次索引变化"));
            }
            Some(step)
        }
        _ => {
            check_report(&before, &release.ledger.target_digest)?;
            None
        }
    };
    let mut attempt_transaction_id = None;
    let present = ledger::check_scope(
        tx,
        api.plan(),
        &release.step,
        release.receipt_history.is_some(),
    )
    .await?;
    let mut switch = None;
    let (previous, after, copy) = match &release.step {
        Step::Baseline => {
            if present {
                return Err(Error("已有数据，不能建立空库基线"));
            }
            ledger::initialize(tx).await?;
            (None, before, None)
        }
        Step::Upgrade {
            evidence,
            next,
            change,
        } => {
            if present != (evidence.data_state() == DataState::Present) {
                return Err(Error("存量状态已改变"));
            }
            let last = evidence.ledger().ok_or(Error("缺少上版账本"))?;
            ledger::check_head(tx, last).await?;
            if let Change::Switch(binding) = change {
                batch::check_switch(tx, api.plan(), last, binding).await?;
                switch = Some(binding);
            }
            if let Change::Rename(column) = change {
                let sql = format!(
                    "ALTER TABLE ONLY {} RENAME COLUMN {} TO {}",
                    quote(&column.table),
                    quote(&column.from),
                    quote(&column.to)
                );
                tx.batch_execute(&sql).await?;
            }
            let (after, copy) = match change {
                Change::Index(step) => {
                    attempt_transaction_id =
                        Some(step.confirm(tx, release, &last.release_id).await?);
                    let binding = &step.binding;
                    let report = api
                        .refresh_index(tx, &before, next, &binding.model_id, &binding.field_id)
                        .await
                        .map_err(|_| Error("普通索引增量或目录复核未通过"))?;
                    (report, None)
                }
                Change::Extend(copy) => {
                    let report = api
                        .extend_text(tx, &before, next, &copy.model_id, &copy.target_field_id)
                        .await
                        .map_err(|_| Error("扩列或目录复核未通过"))?;
                    (report, Some(copy))
                }
                _ => (
                    api.refresh_deployment(tx, &before, next)
                        .await
                        .map_err(|_| Error("目标结构或部署复核未通过"))?,
                    None,
                ),
            };
            check_report(&after, &release.ledger.target_digest)?;
            (Some(last.release_id.as_str()), after, copy)
        }
    };
    let transaction_id = ledger::append(tx, release, previous).await?;
    if let Some(binding) = copy {
        batch::initialize(tx, &release.ledger, binding).await?;
    }
    serde_json::to_vec(&Record {
        ledger: &release.ledger,
        copy,
        switch,
        index: index.map(|step| &step.binding),
        index_oid: index.and_then(|step| step.oid.as_deref()),
        attempt_transaction_id,
        previous_release_id: previous,
        transaction_id,
        verification_id: after.verification_id(),
        checked_at: after.checked_at(),
        snapshot: after.snapshot(),
        outcome: "committed",
    })
    .map_err(|_| Error("无法记录迁移结果"))
}

async fn execute(args: &[OsString]) -> Result<ExitCode> {
    let (database, owner, old, release) = input(args)?;
    if args[0] == "backfill" {
        return batch::run(database, owner, &release).await;
    }
    let creating = args[0] == "index";
    let index = match &release.step {
        Step::Upgrade {
            change: Change::Index(step),
            ..
        } => {
            if creating == step.oid.is_some() {
                return Err(Error("创建前须省略索引 OID，收尾前须独立核准实际 OID"));
            }
            true
        }
        _ if creating => return Err(Error("此命令需要单独批准的索引追加")),
        _ => false,
    };
    let api = Api::new(old, database, vec![], None).map_err(|_| Error("无法核准原部署"))?;
    let mut connection = api
        .migration_owner(&owner, &release.ledger.target_digest)
        .await
        .map_err(|_| Error("目标库或独立所有者未通过核对"))?;
    if index {
        connection
            .lock_index_step()
            .await
            .map_err(|_| Error("未能取得本次索引的专属会话锁"))?;
        if creating {
            let attempt = index::start(&api, &mut connection, &release).await?;
            return output(&attempt, ExitCode::SUCCESS);
        }
    }
    let (tx, report) = match &release.receipt_history {
        Some(history) => connection.verify_receipt_locked(history).await,
        None => connection.verify_locked().await,
    }
    .map_err(|_| Error("未能锁定并核准上版结构"))?;
    let record = match apply(&api, &tx, report, &release).await {
        Ok(record) => record,
        Err(cause) => {
            tx.rollback()
                .await
                .map_err(|_| Error("回滚未获确认，须核实数据库与账本"))?;
            return Err(cause);
        }
    };
    if let Some(history) = &release.receipt_history
        && api.check_receipt_history(&tx, history).await.is_err()
    {
        tx.rollback()
            .await
            .map_err(|_| Error("回滚未确认，须核实数据库和账本"))?;
        return Err(Error("回执元数据、历史或独占状态变化，已回滚"));
    }
    tx.commit()
        .await
        .map_err(|_| Error("提交结果未知，请按发布身份复核账本，禁止重试"))?;
    output(&record, ExitCode::SUCCESS)
}

fn output(record: &[u8], status: ExitCode) -> Result<ExitCode> {
    std::io::stdout()
        .lock()
        .write_all(record)
        .map_err(|_| Error("事务已结束，输出失败，请核实账本和批次记录"))?;
    Ok(status)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match execute(&std::env::args_os().skip(1).collect::<Vec<_>>()).await {
        Ok(status) => status,
        Err(Error(message)) => {
            eprintln!("{message}");
            ExitCode::from(2)
        }
    }
}
