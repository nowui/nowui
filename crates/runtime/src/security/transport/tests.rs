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
    io::{self, Cursor, Read, Write},
    sync::mpsc::{Receiver, Sender, channel},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;
struct Pipe(
    Sender<Vec<u8>>,
    Receiver<Vec<u8>>,
    Cursor<Vec<u8>>,
    Option<Sender<()>>,
);
impl Write for Pipe {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.0
            .send(b.to_vec())
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        Ok(b.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl Read for Pipe {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        if b.is_empty() {
            return Ok(0);
        }
        if self.2.position() as usize == self.2.get_ref().len() {
            if let Some(signal) = self.3.take() {
                signal.send(()).unwrap();
            }
            self.2 = Cursor::new(
                self.1
                    .recv_timeout(Duration::from_secs(2))
                    .map_err(|_| io::ErrorKind::TimedOut)?,
            );
        }
        self.2.read(b)
    }
}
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

fn connect(client: &Endpoint, server: &Endpoint) -> Result<(Channel<Pipe>, Channel<Pipe>), Error> {
    let (a, b) = channel();
    let (c, d) = channel();
    std::thread::scope(|scope| {
        let handle =
            scope.spawn(move || server.handshake(SCOPE, Pipe(a, d, Cursor::default(), None)));
        let first = client.handshake(SCOPE, Pipe(c, b, Cursor::default(), None));
        let second = handle.join().unwrap();
        Ok((first?, second?))
    })
}

fn exchange(client: &Endpoint, server: &Endpoint) -> Result<(), Error> {
    let (mut a, mut b) = connect(client, server)?;
    let expected = ("TLSv1.3", server.profile.suite());
    assert_eq!(a.negotiated(), expected);
    assert_eq!(b.negotiated(), expected);
    b.bind(SCOPE)?.write_all(&[1]).unwrap();
    let mut reply = [0];
    a.bind(SCOPE)?.read_exact(&mut reply).unwrap();
    assert_eq!(reply, [1]);
    Ok(())
}

#[test]
fn requires_the_selected_profile_on_both_ends() -> Result<(), Error> {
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
            exchange(&client, &server),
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

#[test]
fn rotation_invalidates_old_connections_and_rejects_same_name_substitutes() -> Result<(), Error> {
    let mut pair = Pair::new(true)?;
    let mut left = Policy::new(SCOPE, Role::Client, Profile::Sm4GcmSm3)?;
    let mut right = Policy::new(SCOPE, Role::Server, Profile::Sm4GcmSm3)?;
    let client = left.activate(pair.credentials(Role::Client))?;
    let server = right.activate(pair.credentials(Role::Server))?;
    let (mut a, mut b) = connect(&client, &server)?;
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
        assert!(a.bind(wrong).is_err());
        assert_blocked(&client, wrong);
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
    assert_eq!(
        old.write(&[1]).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    assert!(old.flush().is_err());
    assert_blocked(&server, SCOPE);
    assert_eq!(exchange(&client, &replacement), Err(Error::Rejected));
    let updated = left.activate(pair.credentials(Role::Client))?;
    assert!(a.bind(SCOPE).is_err());
    exchange(&updated, &replacement)?;
    Ok(())
}

#[test]
fn withdrawal_during_blocking_read_leaves_the_destination_untouched() -> Result<(), Error> {
    let pair = Pair::new(true)?;
    let mut left = Policy::new(SCOPE, Role::Client, Profile::Sm4GcmSm3)?;
    let mut right = Policy::new(SCOPE, Role::Server, Profile::Sm4GcmSm3)?;
    let client = left.activate(pair.credentials(Role::Client))?;
    let server = right.activate(pair.credentials(Role::Server))?;
    let (mut a, mut b) = connect(&client, &server)?;
    let (signal, waiting) = channel();
    a.stream.get_mut().3 = Some(signal);
    let worker = std::thread::spawn(move || {
        let mut destination = [7; 4];
        let error = a.bind(SCOPE).unwrap().read(&mut destination).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(destination, [7; 4]);
        assert!(a.bind(SCOPE).is_err());
    });
    waiting.recv_timeout(Duration::from_secs(2)).unwrap();
    left.revoke();
    b.bind(SCOPE)?.write_all(&[1; 4]).unwrap();
    worker.join().unwrap();
    assert_blocked(&client, SCOPE);
    Ok(())
}

fn assert_blocked(endpoint: &Endpoint, scope: Scope) {
    let mut probe = Cursor::new(Vec::new());
    assert!(matches!(
        endpoint.handshake(scope, &mut probe),
        Err(Error::Rejected)
    ));
    assert!(probe.into_inner().is_empty());
}

#[test]
fn withdrawal_in_a_write_does_not_confirm_delivery() -> Result<(), Error> {
    let pair = Pair::new(true)?;
    let mut left = Policy::new(SCOPE, Role::Client, Profile::Sm4GcmSm3)?;
    let mut right = Policy::new(SCOPE, Role::Server, Profile::Sm4GcmSm3)?;
    let client = left.activate(pair.credentials(Role::Client))?;
    let server = right.activate(pair.credentials(Role::Server))?;
    let (mut a, mut b) = connect(&client, &server)?;
    let mut session = a.bind(SCOPE)?;
    let result = session.send(|stream| {
        let sent = stream.write(&[1]);
        left.revoke();
        sent
    });
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    assert!(session.write(&[2]).is_err());
    let mut received = [0];
    b.bind(SCOPE)?.read_exact(&mut received).unwrap();
    assert_eq!(received, [1]);
    Ok(())
}
