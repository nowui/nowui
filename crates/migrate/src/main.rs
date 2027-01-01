//! 独立的隔离迁移入口。业务进程不接收迁移授权文件。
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

use plan::{Approval, Release, Step};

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
    database: Database,
    owner: Database,
    approval: Approval,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Record<'a> {
    ledger: &'a Ledger,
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
    nowui_compiler::read_plan(raw).map_err(|_| Error("计划未通过编译器重读核对"))
}

fn input(args: &[OsString]) -> Result<(Database, Database, ApiPlan, Release)> {
    let load_settings = |file| {
        serde_json::from_slice::<Settings>(&load(file, true)?)
            .map_err(|_| Error("独立迁移配置无效"))
    };
    match args {
        [mode, settings, plan] if mode == "baseline" => {
            let settings = load_settings(settings)?;
            let bytes = load(plan, false)?;
            let old = read_plan(&bytes)?;
            let release = settings.approval.baseline(&old, bytes)?;
            Ok((settings.database, settings.owner, old, release))
        }
        [mode, settings, old, next, evidence, original] if mode == "apply" => {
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
            "用法为 nowui-migrate baseline <配置> <初始计划> 或 nowui-migrate apply <配置> <上版计划> <目标计划> <核对资料> <差异原件>",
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
    check_report(&before, &release.ledger.target_digest)?;
    let present =
        ledger::check_scope(tx, api.plan(), matches!(release.step, Step::Baseline)).await?;
    let (previous, after) = match &release.step {
        Step::Baseline => {
            if present {
                return Err(Error("已有数据，不能建立空库基线"));
            }
            ledger::initialize(tx).await?;
            (None, before)
        }
        Step::Upgrade {
            evidence,
            next,
            rename,
        } => {
            if present != (evidence.data_state() == DataState::Present) {
                return Err(Error("存量状态已改变"));
            }
            let last = evidence.ledger().ok_or(Error("缺少上版账本"))?;
            ledger::check_head(tx, last).await?;
            if let Some(column) = rename {
                let sql = format!(
                    "ALTER TABLE ONLY {} RENAME COLUMN {} TO {}",
                    quote(&column.table),
                    quote(&column.from),
                    quote(&column.to)
                );
                tx.batch_execute(&sql).await?;
            }
            let after = api
                .refresh_deployment(tx, &before, next)
                .await
                .map_err(|_| Error("目标结构或部署复核未通过"))?;
            check_report(&after, &release.ledger.target_digest)?;
            (Some(last.release_id.as_str()), after)
        }
    };
    let transaction_id = ledger::append(tx, release, previous).await?;
    serde_json::to_vec(&Record {
        ledger: &release.ledger,
        previous_release_id: previous,
        transaction_id,
        verification_id: after.verification_id(),
        checked_at: after.checked_at(),
        snapshot: after.snapshot(),
        outcome: "committed",
    })
    .map_err(|_| Error("无法记录迁移结果"))
}

async fn execute(args: &[OsString]) -> Result<()> {
    let (database, owner, old, release) = input(args)?;
    let api = Api::new(old, database, vec![], None).map_err(|_| Error("无法核准原部署"))?;
    let mut connection = api
        .migration_owner(&owner, &release.ledger.target_digest)
        .await
        .map_err(|_| Error("目标库或独立所有者未通过核对"))?;
    let (tx, report) = connection
        .verify_locked()
        .await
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
    tx.commit()
        .await
        .map_err(|_| Error("提交结果未知，请按发布身份复核账本，禁止重试"))?;
    std::io::stdout()
        .lock()
        .write_all(&record)
        .map_err(|_| Error("已提交，结果输出失败，请核对账本"))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match execute(&std::env::args_os().skip(1).collect::<Vec<_>>()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(Error(message)) => {
            eprintln!("{message}");
            ExitCode::from(2)
        }
    }
}
