mod http;

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use nowui_ir::ApiPlan;
use nowui_runtime::api::{Api, CollectionVersion, Database, DeleteLockApproval, Grant, Trace};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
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

struct Server {
    api: Api,
    users: HashMap<[u8; 32], Vec<Grant>>,
    traces: mpsc::Sender<Trace>,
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

// 本机隔离联调使用按身份独立生成的随机令牌。只有服务端配置可以授予权限。
fn users(
    tokens: HashMap<String, String>,
    text: &str,
    plan: &ApiPlan,
) -> Result<HashMap<[u8; 32], Vec<Grant>>, &'static str> {
    let mut grants: HashMap<String, Vec<Grant>> =
        serde_json::from_str(text).map_err(|_| "授权文件无效")?;
    let mut users = HashMap::new();
    for (identity, token) in tokens {
        if token.len() != 64 || !token.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("令牌格式无效");
        }
        let allowed = grants.remove(&identity).ok_or("配置的身份没有授权记录")?;
        let mut ids = HashSet::new();
        for grant in &allowed {
            if !ids.insert(&grant.operation_id)
                || !plan.operations.iter().any(|op| op.id == grant.operation_id)
            {
                return Err("操作授权重复或与计划不一致");
            }
        }
        if users
            .insert(Sha256::digest(token).into(), allowed)
            .is_some()
        {
            return Err("身份令牌重复");
        }
    }
    Ok(users)
}

fn trace_writer() -> mpsc::Sender<Trace> {
    let (sender, mut receiver) = mpsc::channel::<Trace>(128);
    std::thread::spawn(move || {
        let mut output = std::io::stdout().lock();
        while let Some(trace) = receiver.blocking_recv() {
            if serde_json::to_writer(&mut output, &trace).is_err() || writeln!(output).is_err() {
                eprintln!("执行记录流已关闭");
                break;
            }
        }
    });
    sender
}

#[tokio::main]
async fn main() -> Result<(), &'static str> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [mode, plan, config, extra @ ..] = args.as_slice() else {
        return Err("需要 init、verify、explain 或 serve，随后指定计划与受限配置");
    };
    let mut plan: ApiPlan =
        serde_json::from_str(&load(plan, false)?).map_err(|_| "ApiPlan 无效")?;
    plan.verify_build_id()
        .map_err(|_| "计划内容与构建标识不一致")?;
    let settings: Settings = serde_json::from_str(&load(config, true)?).map_err(|_| "配置无效")?;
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
        eprintln!("应用未选用操作，无需建表或监听端口");
        return Ok(());
    }
    let api = Api::new(
        plan,
        settings.database,
        settings.delete_locks,
        settings.collection_version,
    )
    .map_err(|_| "计划、锁批准或数据库配置无效")?;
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
        let token = settings.tokens.get(identity).ok_or("样本身份未配置")?;
        let digest: [u8; 32] = Sha256::digest(token).into();
        let grants = users(settings.tokens, &load(file, false)?, api.plan())?;
        let grant = grants
            .get(&digest)
            .and_then(|g| g.iter().find(|g| &g.operation_id == id))
            .ok_or("未获操作授权")?;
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
        eprintln!(
            "{}",
            serde_json::to_string(&report).map_err(|_| "核验结果无效")?
        );
        let sample = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            api.explain(grant, stage, &body),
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
            eprintln!("初始化未确认成功 {error:?}");
            "请核对独立 schema、计划与样本，禁止自动重试"
        }),
        "serve" => {
            let users = users(settings.tokens, &input, api.plan())?;
            let report = api
                .refresh()
                .await
                .map_err(|_| "数据库保护无法确认，禁止启动")?;
            if !report.blocked_operations.is_empty()
                && report.blocked_operations.len() == api.plan().operations.len()
            {
                eprintln!(
                    "{}",
                    serde_json::to_string(&report).map_err(|_| "核对结果无效")?
                );
                return Err("所有操作均缺少必要保护，禁止启动");
            }
            let server = Arc::new(Server {
                api,
                users,
                traces: trace_writer(),
            });
            let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, settings.port))
                .await
                .map_err(|_| "本机端口不可用")?;
            eprintln!(
                "http://{}",
                listener.local_addr().map_err(|_| "本机地址不可用")?
            );
            eprintln!(
                "{}",
                serde_json::to_string(&report).map_err(|_| "核对结果无效")?
            );
            let active = server.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    match active.api.refresh().await {
                        Ok(report) => eprintln!(
                            "{}",
                            serde_json::to_string(&report).expect("核对结果可序列化")
                        ),
                        Err(error) => eprintln!("数据库保护中断，暂停执行 {error:?}"),
                    }
                }
            });
            http::serve(listener, server).await
        }
        _ => Err("未知的运行方式"),
    }
}
