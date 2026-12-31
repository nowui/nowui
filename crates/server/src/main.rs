mod http;

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use nowui_ir::ApiPlan;
use nowui_runtime::api::{Api, Database, Grant, Trace};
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
    tokens: HashMap<String, String>,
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
    let [mode, plan, config, input] = args.as_slice() else {
        return Err("需要 init 或 serve、计划、受限配置和样本或授权文件");
    };
    let plan: ApiPlan = serde_json::from_str(&load(plan, false)?).map_err(|_| "ApiPlan 无效")?;
    let settings: Settings = serde_json::from_str(&load(config, true)?).map_err(|_| "配置无效")?;
    if settings.build_id != plan.build_id {
        return Err("计划与配置版本不一致");
    }
    let api = Api::new(plan, settings.database).map_err(|_| "计划或数据库配置无效")?;
    let input = load(input, false)?;
    match mode.as_str() {
        "init" => api.initialize(&input).await.map_err(|error| {
            eprintln!("初始化未确认成功 {error:?}");
            "请核对独立 schema、计划与样本，禁止自动重试"
        }),
        "serve" => {
            let users = users(settings.tokens, &input, api.plan())?;
            api.verify_build()
                .await
                .map_err(|_| "实例不可用或数据库版本与编译计划不符")?;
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
            http::serve(listener, server).await
        }
        _ => Err("未知的运行方式"),
    }
}
