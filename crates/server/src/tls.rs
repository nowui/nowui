//! 受信宿主只交付已接收的字节流。每条流先完成双向握手，失败直接关闭。
use super::{Server, http};
use nowui_runtime::security::transport::{
    Endpoint, Role,
    policy::{Purpose, Scope},
};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::Semaphore,
    time::timeout,
};

pub struct TlsServer {
    server: Server,
    endpoint: Endpoint,
    scope: Scope,
    capacity: Semaphore,
}

impl TlsServer {
    pub fn bind(server: Server, endpoint: Endpoint, scope: Scope) -> Result<Self, &'static str> {
        if scope.purpose != Purpose::Api || endpoint.check(Role::Server, scope).is_err() {
            return Err("需要本环境和保护域的 API 服务端证书");
        }
        Ok(Self {
            server,
            endpoint,
            scope,
            capacity: Semaphore::new(64),
        })
    }

    pub fn api(&self) -> &nowui_runtime::api::Api {
        self.server.api()
    }

    pub fn metrics(&self) -> super::Metrics {
        self.server.metrics()
    }

    pub async fn serve_connection<S>(&self, stream: S) -> Result<(), &'static str>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let _permit = self.capacity.try_acquire().map_err(|_| "API 连接已满")?;
        let channel = timeout(
            Duration::from_secs(5),
            self.endpoint.handshake(self.scope, stream),
        )
        .await
        .map_err(|_| "API 握手超时")?
        .map_err(|_| "API 握手失败")?;
        let secure = channel.bind(self.scope).map_err(|_| "API 传输资格失效")?;
        http::connection(secure, &self.server, || {
            self.endpoint.check(Role::Server, self.scope).is_ok()
        })
        .await
    }
}
