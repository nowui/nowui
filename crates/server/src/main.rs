mod diagnostics;
use diagnostics::Diagnostics;
use nowui_server::{Observations, Server, explain_grant, serve};

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::num::NonZeroU32;
use std::os::unix::fs::PermissionsExt;
use std::process::ExitCode;
use std::sync::Arc;

use nowui_ir::ApiPlan;
use nowui_runtime::api::{Api, CollectionVersion, Database, DeleteLockApproval};
use serde::Deserialize;
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    #[serde(default)]
    capacity: nowui_runtime::api::CapacityLimits,
    #[serde(default = "all_traces")]
    trace_every: NonZeroU32,
    port: u16,
    database: Database,
    build_id: String,
    #[serde(default)]
    delete_locks: Vec<DeleteLockApproval>,
    #[serde(default, deserialize_with = "collection_version")]
    collection_version: Option<CollectionVersion>,
    tokens: HashMap<String, String>,
}

fn collection_version<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<CollectionVersion>, D::Error> {
    CollectionVersion::deserialize(d).map(Some)
}

fn load(path: &str, private: bool) -> Result<String, &'static str> {
    let file = File::open(path).map_err(|_| "无法打开输入文件")?;
    let metadata = file.metadata().map_err(|_| "不能确认输入文件属性")?;
    if !metadata.is_file() || private && metadata.permissions().mode() & 0o077 != 0 {
        return Err("配置必须是仅当前用户可读的普通文件");
    }
    let mut text = String::new();
    const LIMIT: u64 = 8 * 1024 * 1024;
    file.take(LIMIT + 1)
        .read_to_string(&mut text)
        .map_err(|_| "输入无法读取")?;
    if text.len() as u64 > LIMIT {
        return Err("文件过大");
    }
    Ok(text)
}

fn all_traces() -> NonZeroU32 {
    NonZeroU32::MIN
}

#[tokio::main]
async fn main() -> ExitCode {
    let Ok(output) = Diagnostics::new(std::io::stderr()) else {
        return ExitCode::from(2);
    };
    let result = run(&output).await;
    output.finish(result).await
}

async fn run(output: &Diagnostics) -> Result<(), &'static str> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [mode, plan, config, extra @ ..] = args.as_slice() else {
        return Err("需要 init、verify、explain 或 serve，随后指定计划与受限配置");
    };
    let mut plan: ApiPlan =
        serde_json::from_str(&load(plan, false)?).map_err(|_| "ApiPlan 无效")?;
    plan.verify_build_id()
        .map_err(|_| "计划内容与构建标识不一致")?;
    let settings: Settings = serde_json::from_str(&load(config, true)?).map_err(|_| "配置无效")?;
    settings.capacity.install().map_err(|_| "容量配置无效")?;
    if settings.build_id != plan.build_id {
        return Err("计划与配置版本不一致");
    }
    // 仅声明或导入集合不会开通路由。停用应用也不执行数据库初始化。
    if matches!(mode.as_str(), "init" | "serve")
        && extra.len() == 1
        && plan.operations.is_empty()
        && plan.models.is_empty()
        && settings.delete_locks.is_empty()
        && settings.collection_version.is_none()
        && plan
            .assembly
            .groups
            .iter()
            .all(|group| group.selected_at.is_none() || group.members.is_empty())
    {
        return output
            .write("应用未选用操作，无需建表或监听端口".into())
            .await;
    }
    let api = Api::new(
        plan,
        settings.database,
        settings.delete_locks,
        settings.collection_version,
    )
    .map_err(|_| "计划、锁批准或数据库配置无效")?
    .on_protection_invalidated({
        let output = output.clone();
        move |line| output.record(line)
    });
    if mode == "verify" && extra.is_empty() {
        let report = api
            .verify()
            .await
            .map_err(|_| "未取得完整快照，请核对目标库、连接环境、权限和构建标识")?;
        println!(
            "{}",
            serde_json::to_string(&report).map_err(|_| "无法输出核对结果")?
        );
        return if report.blocked_operations.is_empty() {
            Ok(())
        } else {
            Err("结构保护不符，禁止切换")
        };
    }
    if mode == "explain" {
        let [file, identity, id, stage] = extra else {
            return Err("请指定授权文件、样本身份、操作编号和采样阶段");
        };
        let grant = explain_grant(
            settings.tokens,
            &load(file, false)?,
            api.plan(),
            identity,
            id,
        )?;
        let mut body = Vec::new();
        let max_bytes = nowui_runtime::api::MAX_REQUEST_BYTES;
        std::io::stdin()
            .take((max_bytes + 1) as u64)
            .read_to_end(&mut body)
            .map_err(|_| "无法读取样本")?;
        if body.len() > max_bytes {
            return Err("样本超限");
        }
        let report = api
            .refresh()
            .await
            .map_err(|_| "采样前未取得完整核验报告")?;
        output
            .write(serde_json::to_string(&report).map_err(|_| "核验结果无效")?)
            .await?;
        let sample = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            api.explain(&grant, stage, &body),
        )
        .await
        .map_err(|_| "计划采样超时")?
        .map_err(|_| "未取得样本计划，请核对准入、授权、输入和阶段")?;
        println!(
            "{}",
            serde_json::to_string(&sample).map_err(|_| "无法输出采样结果")?
        );
        return Ok(());
    }
    let (file, owner) = match extra {
        [file] => (file, None),
        [file, owner] if mode == "init" => {
            let db = serde_json::from_str(&load(owner, true)?).map_err(|_| "所有者配置无效")?;
            (file, Some(db))
        }
        _ => return Err("请指定样本或授权文件，仅初始化可另传所有者配置，集合版本初始化必传"),
    };
    let input = load(file, false)?;
    match mode.as_str() {
        "init" => api.initialize(&input, owner).await.map_err(|error| {
            output.record(format!("初始化未确认成功 {error:?}"));
            "请核对独立 schema、计划与样本，禁止自动重试"
        }),
        "serve" => {
            let observations = Observations::new(settings.trace_every, std::io::stdout())
                .map_err(|_| "执行记录线程未能启动")?;
            let server = Arc::new(Server::new(api, settings.tokens, &input, observations)?);
            let report = server
                .api()
                .refresh()
                .await
                .map_err(|_| "数据库保护无法确认，禁止启动")?;
            if !report.blocked_operations.is_empty()
                && report.blocked_operations.len() == server.api().plan().operations.len()
            {
                output
                    .write(serde_json::to_string(&report).map_err(|_| "核对结果无效")?)
                    .await?;
                return Err("所有操作均缺少必要保护，禁止启动");
            }
            let mut interrupt = signal(SignalKind::interrupt()).map_err(|_| "无法监听中断信号")?;
            let mut terminate = signal(SignalKind::terminate()).map_err(|_| "无法监听退出信号")?;
            let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, settings.port))
                .await
                .map_err(|_| "本机端口不可用")?;
            output.record(format!(
                "http://{}",
                listener.local_addr().map_err(|_| "本机地址不可用")?
            ));
            output
                .write(serde_json::to_string(&report).map_err(|_| "核对结果无效")?)
                .await?;
            // 保持唯一的保护刷新任务，直到监听和所有连接都已结束。
            let result = {
                let serving = serve(listener, server.clone());
                tokio::pin!(serving);
                let stop = async {
                    tokio::select! {
                        _ = interrupt.recv() => {}
                        _ = terminate.recv() => {}
                        _ = output.failed() => {}
                    }
                    server.stop();
                };
                let refreshing = refresh(&server, output);
                tokio::pin!(refreshing);
                tokio::select! {
                    biased;
                    _ = stop => tokio::select! {
                        result = &mut serving => result,
                        never = &mut refreshing => match never {},
                    },
                    result = &mut serving => result,
                    never = &mut refreshing => match never {},
                }
            };
            let server = Arc::try_unwrap(server).map_err(|_| "服务仍被占用")?;
            let metrics = server.finish().await?;
            output.record(format!(
                "停机 已处理 {} 取消 {} 追踪写出 {} 写失败 {}",
                metrics.started, metrics.cancelled, metrics.written, metrics.write_failed
            ));
            result
        }
        _ => Err("未知的运行方式"),
    }
}

async fn refresh(active: &Server, output: &Diagnostics) -> std::convert::Infallible {
    let mut losses = (0, 0, 0, 0, 0);
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let stats = active.metrics();
        let current = (
            stats.sampled_out,
            stats.queue_full,
            stats.closed,
            stats.expired,
            stats.write_failed,
        );
        if current != losses {
            output.record(format!(
                "追踪累计 未采样 {} 满载 {} 关闭 {} 过期 {} 写失败 {}",
                current.0, current.1, current.2, current.3, current.4
            ));
            losses = current;
        }
        let report = match active.api().refresh().await {
            Ok(report) => serde_json::to_string(&report).expect("核验结果可序列化"),
            Err(error) => format!("数据库保护中断，暂停执行 {error:?}"),
        };
        // 出口故障会同时唤醒停收分支，已接收的请求仍按原准入期限排空。
        let _ = output.write(report).await;
    }
}
