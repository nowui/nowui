//! 可信宿主和本机联调共用 HTTP 限额、操作授权与响应处理。
#![forbid(unsafe_code)]
mod http;
mod observation;
pub mod realtime;
pub use http::serve;
pub use observation::{Metrics, Observations};

#[cfg(feature = "security-openssl")]
mod tls;
#[cfg(feature = "security-openssl")]
pub use tls::TlsServer;
#[cfg(feature = "security-openssl")]
mod web;
#[cfg(feature = "security-openssl")]
pub use web::WebOrigin;

use nowui_ir::ApiPlan;
use nowui_runtime::api::{Api, Grant};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub struct Server {
    api: Api,
    users: HashMap<[u8; 32], Vec<Grant>>,
    observations: Observations,
    stopping: tokio::sync::watch::Sender<bool>,
}

impl Server {
    pub fn new(
        api: Api,
        tokens: HashMap<String, String>,
        grants: &str,
        observations: Observations,
    ) -> Result<Self, &'static str> {
        let users = users(tokens, grants, api.plan())?;
        Ok(Self {
            api,
            users,
            observations,
            stopping: tokio::sync::watch::Sender::new(false),
        })
    }

    /// 不可恢复地停止接收新连接与新请求。已进入处理器的请求仍按原授权核对。
    pub fn stop(&self) {
        self.stopping.send_replace(true);
    }

    async fn stopping(&self) {
        let mut signal = self.stopping.subscribe();
        let _ = signal.wait_for(|stop| *stop).await;
    }

    /// 宿主先结束监听、所有连接和刷新任务，取得实例独占所有权后才可收尾。
    pub async fn finish(self) -> Result<Metrics, &'static str> {
        self.stop();
        drop(self.api);
        self.observations.finish().await
    }

    pub fn metrics(&self) -> Metrics {
        self.observations.metrics()
    }

    pub fn api(&self) -> &Api {
        &self.api
    }
}

/// 联调采样只使用指定身份在当前操作上的授权。
pub fn explain_grant(
    tokens: HashMap<String, String>,
    text: &str,
    plan: &ApiPlan,
    identity: &str,
    operation: &str,
) -> Result<Grant, &'static str> {
    let token = tokens.get(identity).ok_or("样本身份未配置")?;
    let digest: [u8; 32] = Sha256::digest(token).into();
    users(tokens, text, plan)?
        .remove(&digest)
        .and_then(|grants| grants.into_iter().find(|g| g.operation_id == operation))
        .ok_or("未获操作授权")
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
