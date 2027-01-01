//! PostgreSQL 先协商加密，再通过已核准的端点建连。这里不接受按请求选择对端。
use super::{
    Endpoint, Role, Session, denied,
    policy::{Purpose, Scope},
};
use openssl::{hash::MessageDigest, nid::Nid};
use std::{
    future::Future,
    io,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_postgres::tls::{ChannelBinding, MakeTlsConnect, TlsConnect, TlsStream};

#[derive(Clone)]
pub(crate) struct Connector {
    endpoint: Arc<Endpoint>,
    scope: Scope,
}

fn rejected() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

impl Connector {
    pub fn new(endpoint: Arc<Endpoint>, scope: Scope) -> io::Result<Self> {
        if scope.purpose != Purpose::Database
            || endpoint.lease.scope != scope
            || endpoint.role != Role::Client
        {
            return Err(rejected());
        }
        drop(endpoint.lease.check().map_err(denied)?);
        Ok(Self { endpoint, scope })
    }

    fn host(&self) -> &str {
        &self.endpoint.peer_dns
    }

    pub fn config(&self) -> io::Result<tokio_postgres::Config> {
        use tokio_postgres::config::{ChannelBinding, SslMode};
        if !self.active() {
            return Err(rejected());
        }
        // 只用核准名称验证对端。网络地址仍限定在原回环范围。
        let mut config = tokio_postgres::Config::new();
        config
            .host(self.host())
            .hostaddr(std::net::Ipv4Addr::LOCALHOST.into())
            .ssl_mode(SslMode::Require)
            .channel_binding(ChannelBinding::Require);
        Ok(config)
    }

    pub fn same_server(&self, other: &Self) -> bool {
        self.scope == other.scope
            && self.host() == other.host()
            && self.endpoint.profile == other.endpoint.profile
            && self.endpoint.peer_der == other.endpoint.peer_der
    }

    pub fn active(&self) -> bool {
        self.endpoint.lease.check().is_ok()
    }
}

impl<S> MakeTlsConnect<S> for Connector
where
    S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
{
    type Stream = Connection<S>;
    type TlsConnect = Self;
    type Error = io::Error;
    fn make_tls_connect(&mut self, domain: &str) -> io::Result<Self> {
        if domain != self.host() || !self.active() {
            return Err(rejected());
        }
        Ok(self.clone())
    }
}

impl<S> TlsConnect<S> for Connector
where
    S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
{
    type Stream = Connection<S>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<Self::Stream>> + Send>>;
    fn connect(self, stream: S) -> Self::Future {
        Box::pin(async move {
            let channel = self
                .endpoint
                .handshake(self.scope, stream)
                .await
                .map_err(denied)?;
            // tls-server-end-point 使用已核准的服务端证书与其签名使用的摘要。
            // 未识别的算法不参与数据库身份验证。
            let certificate = channel
                .stream
                .ssl()
                .peer_certificate()
                .ok_or_else(rejected)?;
            let signature = certificate.signature_algorithm().object().nid();
            let digest = signature
                .signature_algorithms()
                .ok_or_else(rejected)?
                .digest;
            if !matches!(digest, Nid::SHA256 | Nid::SHA384 | Nid::SHA512 | Nid::SM3) {
                return Err(rejected());
            }
            let hash = MessageDigest::from_nid(digest).ok_or_else(rejected)?;
            let binding = certificate.digest(hash).map_err(|_| rejected())?.to_vec();
            Ok(Connection {
                session: channel.bind(self.scope).map_err(denied)?,
                binding,
            })
        })
    }
}

pub(crate) struct Connection<S> {
    session: Session<S>,
    pub(super) binding: Vec<u8>,
}

impl<S: AsyncRead + AsyncWrite + Unpin> TlsStream for Connection<S> {
    fn channel_binding(&self) -> ChannelBinding {
        ChannelBinding::tls_server_end_point(self.binding.clone())
    }
}
impl<S: AsyncRead + AsyncWrite + Unpin> AsyncRead for Connection<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.session).poll_read(cx, buf)
    }
}
impl<S: AsyncRead + AsyncWrite + Unpin> AsyncWrite for Connection<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.session).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.session).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.session).poll_shutdown(cx)
    }
}
