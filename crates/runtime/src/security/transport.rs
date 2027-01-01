//! 可信宿主按链路提供独立的双向 TLS 策略。采用与服务相同的异步字节流。
//! 每次连接重新验证。吊销来源、策略更新和超时与中断由宿主负责。
#![forbid(unsafe_code)]

use openssl::{
    provider::Provider,
    ssl::{Ssl, SslContext, SslMethod, SslSessionCacheMode, SslVerifyMode, SslVersion},
    stack::Stack,
    x509::{
        X509ExtendedKeyUsage, X509KeyUsage, X509PurposeId, X509Ref, X509StoreContext,
        X509VerifyResult,
        store::X509StoreBuilder,
        verify::{X509CheckFlags, X509VerifyParam, X509VerifyParamRef},
    },
};
use std::{
    io,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

pub mod policy;
pub(crate) mod postgres;
use policy::{Credentials, Lease, Scope};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_openssl::SslStream;
use zeroize::{Zeroize, Zeroizing};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Client,
    Server,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Profile {
    Aes128GcmSha256,
    Sm4GcmSm3,
    Sm4CcmSm3,
}

impl Profile {
    fn suite(self) -> &'static str {
        match self {
            Self::Aes128GcmSha256 => "TLS_AES_128_GCM_SHA256",
            Self::Sm4GcmSm3 => "TLS_SM4_GCM_SM3",
            Self::Sm4CcmSm3 => "TLS_SM4_CCM_SM3",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    InvalidPolicy,
    Unavailable,
    Rejected,
}

impl From<openssl::error::ErrorStack> for Error {
    fn from(_: openssl::error::ErrorStack) -> Self {
        Self::Unavailable
    }
}

pub struct Endpoint {
    context: SslContext,
    role: Role,
    profile: Profile,
    peer_dns: String,
    provider: Arc<Provider>,
    lease: Arc<Lease>,
    peer_der: Vec<u8>,
}

fn check_usage(cert: &X509Ref, role: Role) -> Result<(), Error> {
    let purpose = match role {
        Role::Client => X509ExtendedKeyUsage::SSL_CLIENT,
        Role::Server => X509ExtendedKeyUsage::SSL_SERVER,
    };
    if !cert
        .key_usage()
        .is_some_and(|v| v.contains(X509KeyUsage::DIGITAL_SIGNATURE))
        || !cert
            .extended_key_usage()
            .is_some_and(|v| v.contains(purpose))
    {
        return Err(Error::Rejected);
    }
    Ok(())
}

fn valid_dns(name: &str) -> bool {
    name.len() <= 253
        && name.parse::<std::net::IpAddr>().is_err()
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn verify_peer(params: &mut X509VerifyParamRef, role: Role, name: &str) -> Result<(), Error> {
    params.set_purpose(match role {
        Role::Client => X509PurposeId::SSL_SERVER,
        Role::Server => X509PurposeId::SSL_CLIENT,
    })?;
    params.set_hostflags(X509CheckFlags::NO_WILDCARDS | X509CheckFlags::NEVER_CHECK_SUBJECT);
    params.set_host(name)?;
    Ok(())
}

impl Endpoint {
    /// 只信任指定对端根。本端只发送叶证书，须由对端信任的根直接签发。
    fn new(role: Role, profile: Profile, credentials: Credentials<'_>) -> Result<Self, Error> {
        let Credentials {
            scope: _,
            peer_dns,
            peer_root,
            peer_certificate,
            certificate,
            key,
        } = credentials;
        if !valid_dns(peer_dns) {
            return Err(Error::InvalidPolicy);
        }
        // 其他用途可独立释放其提供方，端点和连接须持有自己的引用。
        let provider = Arc::new(Provider::load(None, "default")?);
        check_usage(certificate, role)?;
        check_usage(
            peer_certificate,
            match role {
                Role::Server => Role::Client,
                Role::Client => Role::Server,
            },
        )?;
        let lease = Arc::new(Lease::new(&credentials)?);
        let mut ctx = SslContext::builder(SslMethod::tls())?;
        ctx.set_min_proto_version(Some(SslVersion::TLS1_3))?;
        ctx.set_max_proto_version(Some(SslVersion::TLS1_3))?;
        ctx.set_ciphersuites(profile.suite())?;
        if profile != Profile::Aes128GcmSha256 {
            ctx.set_groups_list("curveSM2")?;
            ctx.set_sigalgs_list("sm2sig_sm3")?;
        }
        ctx.set_session_cache_mode(SslSessionCacheMode::OFF);
        ctx.set_num_tickets(0)?;
        ctx.set_certificate(certificate)?;
        ctx.set_private_key(key)?;
        ctx.check_private_key()?;
        let mut trust = X509StoreBuilder::new()?;
        trust.add_cert(peer_root.to_owned())?;
        let mut params = X509VerifyParam::new()?;
        verify_peer(&mut params, role, peer_dns)?;
        trust.set_param(&params)?;
        let trust = trust.build();
        let chain = Stack::new()?;
        if !X509StoreContext::new()?
            .init(&trust, peer_certificate, &chain, |ctx| ctx.verify_cert())?
        {
            return Err(Error::Rejected);
        }
        ctx.set_cert_store(trust);
        ctx.set_verify(SslVerifyMode::PEER | SslVerifyMode::FAIL_IF_NO_PEER_CERT);
        Ok(Self {
            context: ctx.build(),
            role,
            profile,
            peer_dns: peer_dns.into(),
            provider,
            lease,
            peer_der: peer_certificate.to_der()?,
        })
    }

    /// 核实已绑定的端点角色、链路范围及当前授权。不能用于推断握手已经完成。
    pub fn check(&self, role: Role, scope: Scope) -> Result<(), Error> {
        if self.role != role || self.lease.scope != scope {
            return Err(Error::Rejected);
        }
        drop(self.lease.check()?);
        Ok(())
    }

    /// 仅证明本端已核准对端。客户端还须由上层协议确认服务端接受了本次请求。
    pub async fn handshake<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        scope: Scope,
        stream: S,
    ) -> Result<Channel<S>, Error> {
        if scope != self.lease.scope {
            return Err(Error::Rejected);
        }
        drop(self.lease.check()?);
        let mut ssl = Ssl::new(&self.context)?;
        if self.role == Role::Client {
            ssl.set_hostname(&self.peer_dns)?;
        }
        verify_peer(ssl.param_mut(), self.role, &self.peer_dns)?;
        let mut stream = SslStream::new(ssl, stream)?;
        match self.role {
            Role::Client => Pin::new(&mut stream).connect().await,
            Role::Server => Pin::new(&mut stream).accept().await,
        }
        .map_err(|_| Error::Rejected)?;
        let tls = stream.ssl();
        let suite = tls.current_cipher().ok_or(Error::Rejected)?.name();
        if tls.verify_result() != X509VerifyResult::OK
            || tls.session_reused()
            || tls.version2() != Some(SslVersion::TLS1_3)
            || suite != self.profile.suite()
        {
            return Err(Error::Rejected);
        }
        let cert = tls.peer_certificate().ok_or(Error::Rejected)?;
        if cert.to_der()? != self.peer_der
            || tls.verified_chain().map(|chain| chain.len()) != Some(2)
        {
            return Err(Error::Rejected);
        }
        let _active = self.lease.check()?;
        Ok(Channel {
            negotiated: (tls.version_str(), suite),
            stream,
            _provider: Arc::clone(&self.provider),
            lease: Arc::clone(&self.lease),
        })
    }
}

/// 不暴露底层明文通道、密钥或可更改的 TLS 上下文。
pub struct Channel<S> {
    stream: SslStream<S>,
    negotiated: (&'static str, &'static str),
    _provider: Arc<Provider>,
    lease: Arc<Lease>,
}

impl<S> Channel<S> {
    pub fn negotiated(&self) -> (&'static str, &'static str) {
        self.negotiated
    }

    /// 连接交给上层协议前，按本次真实环境和用途核对。
    pub fn bind(self, scope: Scope) -> Result<Session<S>, Error> {
        self.check(scope)?;
        Ok(Session {
            channel: self,
            staging: Zeroizing::new(Vec::new()),
        })
    }

    fn check(&self, scope: Scope) -> Result<(), Error> {
        if scope != self.lease.scope {
            return Err(Error::Rejected);
        }
        drop(self.lease.check()?);
        Ok(())
    }
}

/// 已绑定到唯一链路范围，不能将会话转交其他用途。
pub struct Session<S> {
    channel: Channel<S>,
    staging: Zeroizing<Vec<u8>>,
}

fn denied(_: Error) -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncRead for Session<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        drop(this.channel.lease.check().map_err(denied)?);
        // 已撤销的内容不得接触调用者缓冲。每连接复用至多一个 TLS 明文记录。
        let size = buf.remaining().min(16 * 1024);
        if this.staging.len() < size {
            this.staging.resize(size, 0);
        }
        let mut pending = ReadBuf::new(&mut this.staging[..size]);
        let result = Pin::new(&mut this.channel.stream).poll_read(cx, &mut pending);
        let active = this.channel.lease.check();
        if active.is_ok() && matches!(result, Poll::Ready(Ok(()))) {
            buf.put_slice(pending.filled());
        }
        pending.filled_mut().zeroize();
        let _active = active.map_err(denied)?;
        result
    }
}

impl<S: Unpin> Session<S> {
    // 交给底层的写入无法撤回。复核失败时交付状态未知，不得自动重发。
    fn send<T>(
        &mut self,
        action: impl FnOnce(Pin<&mut SslStream<S>>) -> Poll<io::Result<T>>,
    ) -> Poll<io::Result<T>> {
        drop(self.channel.lease.check().map_err(denied)?);
        let result = action(Pin::new(&mut self.channel.stream));
        let _active = self.channel.lease.check().map_err(denied)?;
        result
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncWrite for Session<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.send(|stream| stream.poll_write(cx, buf))
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.send(|stream| stream.poll_flush(cx))
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.send(|stream| stream.poll_shutdown(cx))
    }
}
