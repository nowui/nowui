use super::{
    Channel, Endpoint, Error, Profile, Role,
    policy::{Credentials, Policy, Purpose, Scope},
};
use openssl::{
    asn1::Asn1Time,
    bn::BigNum,
    error::ErrorStack,
    hash::MessageDigest,
    pkey::{PKey, Private},
    x509::{extension::*, *},
};
use std::{
    io,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex};
use uuid::Uuid;

struct Id(X509, PKey<Private>);
fn issue(
    n: u32,
    name: &str,
    issuer: Option<&Id>,
    role: Role,
    gm: bool,
    expired: bool,
) -> Result<Id, ErrorStack> {
    let _provider = openssl::provider::Provider::load(None, "default")?;
    let key = if gm {
        let mut ctx = openssl::pkey_ctx::PkeyCtx::new_id(openssl::pkey::Id::SM2)?;
        ctx.keygen_init()?;
        ctx.keygen()?
    } else {
        PKey::ec_gen("prime256v1")?
    };
    let md = if gm {
        MessageDigest::sm3()
    } else {
        MessageDigest::sha256()
    };
    let mut dn = X509NameBuilder::new()?;
    dn.append_entry_by_text("CN", name)?;
    let dn = dn.build();
    let mut x = X509::builder()?;
    x.set_version(2)?;
    let serial = BigNum::from_u32(n)?.to_asn1_integer()?;
    x.set_serial_number(&serial)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let start = Asn1Time::from_unix(now - 3600)?;
    let end = Asn1Time::from_unix(now + if expired { -60 } else { 3600 })?;
    x.set_not_before(&start)?;
    x.set_not_after(&end)?;
    x.set_subject_name(&dn)?;
    x.set_pubkey(&key)?;
    if let Some(ca) = issuer {
        x.set_issuer_name(ca.0.subject_name())?;
        x.append_extension(BasicConstraints::new().critical().build()?)?;
        x.append_extension(KeyUsage::new().critical().digital_signature().build()?)?;
        let mut eku = ExtendedKeyUsage::new();
        if role == Role::Server {
            eku.server_auth();
        } else {
            eku.client_auth();
        }
        x.append_extension(eku.build()?)?;
        let san = SubjectAlternativeName::new()
            .dns(name)
            .build(&x.x509v3_context(Some(&ca.0), None))?;
        x.append_extension(san)?;
        x.sign(&ca.1, md)?;
    } else {
        x.set_issuer_name(&dn)?;
        x.append_extension(BasicConstraints::new().critical().ca().build()?)?;
        x.append_extension(KeyUsage::new().critical().key_cert_sign().build()?)?;
        x.sign(&key, md)?;
    }
    Ok(Id(x.build(), key))
}

struct Pair {
    root: Id,
    client: Id,
    server: Id,
}

impl Pair {
    fn new(gm: bool) -> Result<Self, Error> {
        let root = issue(1, "root.invalid", None, Role::Server, gm, false)?;
        let client = issue(2, "client.invalid", Some(&root), Role::Client, gm, false)?;
        let server = issue(3, "server.invalid", Some(&root), Role::Server, gm, false)?;
        Ok(Self {
            root,
            client,
            server,
        })
    }

    fn credentials(&self, role: Role) -> Credentials<'_> {
        let (local, peer, peer_dns) = match role {
            Role::Client => (&self.client, &self.server, "server.invalid"),
            Role::Server => (&self.server, &self.client, "client.invalid"),
        };
        Credentials {
            scope: SCOPE,
            peer_dns,
            peer_root: &self.root.0,
            peer_certificate: &peer.0,
            certificate: &local.0,
            key: &local.1,
        }
    }
}

const SCOPE: Scope = Scope {
    environment: Uuid::from_u128(1),
    domain: Uuid::from_u128(2),
    purpose: Purpose::Api,
};

async fn connect(
    client: &Endpoint,
    server: &Endpoint,
) -> Result<(Channel<DuplexStream>, Channel<DuplexStream>), Error> {
    let (a, b) = duplex(8 * 1024);
    let attempts =
        async { tokio::try_join!(client.handshake(SCOPE, a), server.handshake(SCOPE, b)) };
    tokio::time::timeout(Duration::from_secs(2), attempts)
        .await
        .unwrap()
}

async fn exchange(client: &Endpoint, server: &Endpoint) -> Result<(), Error> {
    let (a, b) = connect(client, server).await?;
    let expected = ("TLSv1.3", server.profile.suite());
    assert_eq!(a.negotiated(), expected);
    assert_eq!(b.negotiated(), expected);
    b.bind(SCOPE)?.write_all(&[1]).await.unwrap();
    let mut reply = [0];
    a.bind(SCOPE)?.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply, [1]);
    Ok(())
}

#[tokio::test]
async fn requires_the_selected_profile_on_both_ends() -> Result<(), Error> {
    let regular = Pair::new(false)?;
    let gm = Pair::new(true)?;
    let aes = Profile::Aes128GcmSha256;
    let gcm = Profile::Sm4GcmSm3;
    let ccm = Profile::Sm4CcmSm3;
    for (first, second) in [
        (aes, aes),
        (gcm, gcm),
        (ccm, ccm),
        (gcm, aes),
        (ccm, aes),
        (gcm, ccm),
    ] {
        let pair = |profile| if profile == aes { &regular } else { &gm };
        let mut left = Policy::new(SCOPE, Role::Client, first)?;
        let mut right = Policy::new(SCOPE, Role::Server, second)?;
        let client = left.activate(pair(first).credentials(Role::Client))?;
        let server = right.activate(pair(second).credentials(Role::Server))?;
        assert_eq!(
            exchange(&client, &server).await,
            if first == second {
                Ok(())
            } else {
                Err(Error::Rejected)
            }
        );
    }
    Ok(())
}

#[test]
fn verifies_trust_names_usage_and_expiry() -> Result<(), Error> {
    let pair = Pair::new(true)?;
    let mut policy = Policy::new(SCOPE, Role::Client, Profile::Sm4GcmSm3)?;
    let other = issue(4, "root.invalid", None, Role::Server, true, false)?;
    let credentials = || pair.credentials(Role::Client);
    for peer_dns in ["", "*.invalid", ".invalid", "127.0.0.1", "x\0.invalid"] {
        assert!(matches!(
            policy.activate(Credentials {
                peer_dns,
                ..credentials()
            }),
            Err(Error::InvalidPolicy)
        ));
    }
    let expired = issue(
        5,
        "client.invalid",
        Some(&pair.root),
        Role::Client,
        true,
        true,
    )?;
    let expired_peer = issue(
        6,
        "server.invalid",
        Some(&pair.root),
        Role::Server,
        true,
        true,
    )?;
    for bad in [
        pair.credentials(Role::Server),
        Credentials {
            peer_dns: "wrong.invalid",
            ..credentials()
        },
        Credentials {
            peer_root: &other.0,
            ..credentials()
        },
        Credentials {
            certificate: &expired.0,
            key: &expired.1,
            ..credentials()
        },
        Credentials {
            peer_certificate: &expired_peer.0,
            ..credentials()
        },
    ] {
        assert!(matches!(policy.activate(bad), Err(Error::Rejected)));
    }
    Ok(())
}

#[tokio::test]
async fn rotation_invalidates_old_connections_and_rejects_same_name_substitutes()
-> Result<(), Error> {
    let mut pair = Pair::new(true)?;
    let mut left = Policy::new(SCOPE, Role::Client, Profile::Sm4GcmSm3)?;
    let mut right = Policy::new(SCOPE, Role::Server, Profile::Sm4GcmSm3)?;
    let client = left.activate(pair.credentials(Role::Client))?;
    let server = right.activate(pair.credentials(Role::Server))?;
    server.check(Role::Server, SCOPE)?;
    assert_eq!(server.check(Role::Client, SCOPE), Err(Error::Rejected));
    let (a, b) = connect(&client, &server).await?;
    for wrong in [
        Purpose::Database,
        Purpose::Cache,
        Purpose::Messaging,
        Purpose::File,
        Purpose::Realtime,
    ]
    .map(|purpose| Scope { purpose, ..SCOPE })
    .into_iter()
    .chain([
        Scope {
            environment: Uuid::from_u128(3),
            ..SCOPE
        },
        Scope {
            domain: Uuid::from_u128(4),
            ..SCOPE
        },
    ]) {
        assert!(matches!(
            left.activate(Credentials {
                scope: wrong,
                ..pair.credentials(Role::Client)
            }),
            Err(Error::Rejected)
        ));
        assert!(a.check(wrong).is_err());
        assert_eq!(server.check(Role::Server, wrong), Err(Error::Rejected));
        assert_blocked(&client, wrong).await;
    }
    let mut old = b.bind(SCOPE)?;
    pair.server = issue(
        4,
        "server.invalid",
        Some(&pair.root),
        Role::Server,
        true,
        false,
    )?;
    let replacement = right.activate(pair.credentials(Role::Server))?;
    assert_eq!(server.check(Role::Server, SCOPE), Err(Error::Rejected));
    replacement.check(Role::Server, SCOPE)?;
    assert_eq!(
        old.write(&[1]).await.unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    assert!(old.flush().await.is_err());
    assert_blocked(&server, SCOPE).await;
    assert_eq!(exchange(&client, &replacement).await, Err(Error::Rejected));
    let updated = left.activate(pair.credentials(Role::Client))?;
    assert!(a.bind(SCOPE).is_err());
    exchange(&updated, &replacement).await?;
    Ok(())
}

async fn assert_blocked(endpoint: &Endpoint, scope: Scope) {
    let (a, mut b) = duplex(1024);
    assert!(matches!(
        endpoint.handshake(scope, a).await,
        Err(Error::Rejected)
    ));
    assert_eq!(b.read(&mut [0u8]).await.unwrap(), 0);
}

#[tokio::test]
async fn withdrawal_during_pending_read_leaves_the_destination_untouched() -> Result<(), Error> {
    let pair = Pair::new(true)?;
    let mut left = Policy::new(SCOPE, Role::Client, Profile::Sm4GcmSm3)?;
    let mut right = Policy::new(SCOPE, Role::Server, Profile::Sm4GcmSm3)?;
    let client = left.activate(pair.credentials(Role::Client))?;
    let server = right.activate(pair.credentials(Role::Server))?;
    let (a, b) = connect(&client, &server).await?;
    let mut stream = a.bind(SCOPE)?;
    let mut destination = [7; 4];
    let mut read = std::pin::pin!(stream.read(&mut destination));
    assert!(
        read.as_mut()
            .poll(&mut std::task::Context::from_waker(std::task::Waker::noop()))
            .is_pending()
    );
    left.revoke();
    b.bind(SCOPE)?.write_all(&[1; 4]).await.unwrap();
    assert_eq!(
        read.await.unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    assert_eq!(destination, [7; 4]);
    assert_blocked(&client, SCOPE).await;
    Ok(())
}

#[tokio::test]
async fn withdrawal_in_a_write_does_not_confirm_delivery() -> Result<(), Error> {
    let pair = Pair::new(true)?;
    let mut left = Policy::new(SCOPE, Role::Client, Profile::Sm4GcmSm3)?;
    let mut right = Policy::new(SCOPE, Role::Server, Profile::Sm4GcmSm3)?;
    let client = left.activate(pair.credentials(Role::Client))?;
    let server = right.activate(pair.credentials(Role::Server))?;
    let (a, b) = connect(&client, &server).await?;
    let mut session = a.bind(SCOPE)?;
    let result = std::future::poll_fn(|cx| {
        session.send(|stream| {
            use tokio::io::AsyncWrite;
            let result = stream.poll_write(cx, &[1]);
            left.revoke();
            result
        })
    })
    .await;
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    assert!(session.write(&[2]).await.is_err());
    let mut received = [0];
    b.bind(SCOPE)?.read_exact(&mut received).await.unwrap();
    assert_eq!(received, [1]);
    Ok(())
}

#[tokio::test]
async fn database_uses_approved_scope_and_certificate_on_every_connection() -> Result<(), Error> {
    use super::postgres::Connector;
    use std::sync::Arc;
    use tokio_postgres::tls::{MakeTlsConnect, TlsConnect};
    let scope = Scope {
        purpose: Purpose::Database,
        ..SCOPE
    };
    for profile in [
        Profile::Aes128GcmSha256,
        Profile::Sm4GcmSm3,
        Profile::Sm4CcmSm3,
    ] {
        let gm = profile != Profile::Aes128GcmSha256;
        let pair = Pair::new(gm)?;
        let mut left = Policy::new(scope, Role::Client, profile)?;
        let mut right = Policy::new(scope, Role::Server, profile)?;
        let client = Arc::new(left.activate(Credentials {
            scope,
            ..pair.credentials(Role::Client)
        })?);
        let server = Arc::new(right.activate(Credentials {
            scope,
            ..pair.credentials(Role::Server)
        })?);
        assert!(Connector::new(client.clone(), SCOPE).is_err());
        assert!(Connector::new(server.clone(), scope).is_err());
        let mut factory = Connector::new(client, scope).unwrap();
        let make = |factory: &mut Connector, name: &str| {
            <Connector as MakeTlsConnect<DuplexStream>>::make_tls_connect(factory, name)
        };
        assert!(make(&mut factory, "wrong.invalid").is_err());
        let connector = make(&mut factory, "server.invalid").unwrap();
        let (a, b) = duplex(8192);
        let (first, second) = tokio::join!(connector.connect(a), server.handshake(scope, b));
        let mut connection = first.unwrap();
        let hash = if gm {
            MessageDigest::sm3()
        } else {
            MessageDigest::sha256()
        };
        assert_eq!(
            connection.binding.as_slice(),
            pair.server.0.digest(hash)?.as_ref()
        );
        let mut receiver = second?.bind(scope)?;
        connection.write_all(&[1]).await.unwrap();
        let mut buf = [0];
        receiver.read_exact(&mut buf).await.unwrap();
        assert_eq!(buf, [1]);
        left.revoke();
        assert!(make(&mut factory, "server.invalid").is_err());
        assert!(connection.write_all(&[2]).await.is_err());
    }
    Ok(())
}

#[tokio::test]
async fn postgres_rejects_unencrypted_transport_before_sending_startup() -> Result<(), Error> {
    use super::postgres::Connector;
    use tokio_postgres::config::{ChannelBinding, SslMode};
    let pair = Pair::new(false)?;
    let scope = Scope {
        purpose: Purpose::Database,
        ..SCOPE
    };
    let mut policy = Policy::new(scope, Role::Client, Profile::Aes128GcmSha256)?;
    let endpoint = policy.activate(Credentials {
        scope,
        ..pair.credentials(Role::Client)
    })?;
    let tls = Connector::new(endpoint.into(), scope).unwrap();
    let mut config = tls.config().unwrap();
    assert_eq!(config.get_ssl_mode(), SslMode::Require);
    assert_eq!(config.get_channel_binding(), ChannelBinding::Require);
    assert_eq!(
        config.get_hostaddrs(),
        &[std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)]
    );
    config.user("reader");
    let (a, mut b) = duplex(1024);
    let peer = async {
        let mut request = [0; 8];
        b.read_exact(&mut request).await.unwrap();
        b.write_all(b"N").await.unwrap();
        assert_eq!(b.read(&mut [0]).await.unwrap(), 0);
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(config.connect_raw(a, tls.clone()), peer)
    })
    .await
    .unwrap();
    assert!(result.is_err());
    policy.revoke();
    assert!(tls.config().is_err());
    Ok(())
}
