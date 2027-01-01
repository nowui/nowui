//! 可信宿主按链路提供独立的双向 TLS 策略。仅支持阻塞字节流，超时由宿主设置。
//! 每次连接重新验证。存量连接的失效处置和吊销检查须由上层另行落实。
#![forbid(unsafe_code)]

use openssl::{
    asn1::Asn1Time,
    pkey::{PKeyRef, Private},
    provider::Provider,
    ssl::{Ssl, SslContext, SslMethod, SslSessionCacheMode, SslStream, SslVerifyMode, SslVersion},
    x509::{
        X509ExtendedKeyUsage, X509KeyUsage, X509PurposeId, X509Ref, X509VerifyResult,
        store::X509StoreBuilder, verify::X509CheckFlags,
    },
};
use std::{
    io::{self, Read, Write},
    sync::Arc,
};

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

impl Endpoint {
    /// 只信任指定对端根。本端只发送叶证书，须由对端信任的根直接签发。
    pub fn new(
        role: Role,
        profile: Profile,
        peer_dns: &str,
        peer_root: &X509Ref,
        certificate: &X509Ref,
        key: &PKeyRef<Private>,
    ) -> Result<Self, Error> {
        if !valid_dns(peer_dns) {
            return Err(Error::InvalidPolicy);
        }
        // 其他用途可独立释放其提供方，端点和连接须持有自己的引用。
        let provider = Arc::new(Provider::load(None, "default")?);
        check_usage(certificate, role)?;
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
        ctx.set_cert_store(trust.build());
        ctx.set_verify(SslVerifyMode::PEER | SslVerifyMode::FAIL_IF_NO_PEER_CERT);
        Ok(Self {
            context: ctx.build(),
            role,
            profile,
            peer_dns: peer_dns.into(),
            provider,
        })
    }

    /// 仅证明本端已核准对端。客户端还须由上层协议确认服务端接受了本次请求。
    pub fn handshake<S: Read + Write>(&self, stream: S) -> Result<Channel<S>, Error> {
        // 即使对端不请求客户端证书，也不能继续使用已过期的本端身份。
        let local = self.context.certificate().ok_or(Error::Rejected)?;
        let now = Asn1Time::days_from_now(0)?;
        if local.not_before().compare(&now)?.is_gt() || !local.not_after().compare(&now)?.is_gt() {
            return Err(Error::Rejected);
        }
        let mut ssl = Ssl::new(&self.context)?;
        let (peer, purpose) = match self.role {
            Role::Client => {
                ssl.set_hostname(&self.peer_dns)?;
                (Role::Server, X509PurposeId::SSL_SERVER)
            }
            Role::Server => (Role::Client, X509PurposeId::SSL_CLIENT),
        };
        let params = ssl.param_mut();
        params.set_purpose(purpose)?;
        params.set_hostflags(X509CheckFlags::NO_WILDCARDS | X509CheckFlags::NEVER_CHECK_SUBJECT);
        params.set_host(&self.peer_dns)?;
        let mut stream = SslStream::new(ssl, stream)?;
        match self.role {
            Role::Client => stream.connect(),
            Role::Server => stream.accept(),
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
        check_usage(&cert, peer)?;
        Ok(Channel {
            negotiated: (tls.version_str(), suite),
            stream,
            _provider: Arc::clone(&self.provider),
        })
    }
}

/// 不暴露底层明文通道、密钥或可更改的 TLS 上下文。
pub struct Channel<S> {
    stream: SslStream<S>,
    negotiated: (&'static str, &'static str),
    _provider: Arc<Provider>,
}

impl<S: Read + Write> Channel<S> {
    pub fn negotiated(&self) -> (&'static str, &'static str) {
        self.negotiated
    }
}

impl<S: Read + Write> Read for Channel<S> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.stream.read(buf)
    }
}

impl<S: Read + Write> Write for Channel<S> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.stream.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}
