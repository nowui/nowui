use super::{Endpoint, Error, Profile, Role};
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
struct Pipe(Sender<Vec<u8>>, Receiver<Vec<u8>>, Cursor<Vec<u8>>);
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

    fn client(&self, profile: Profile) -> Result<Endpoint, Error> {
        Endpoint::new(
            Role::Client,
            profile,
            "server.invalid",
            &self.root.0,
            &self.client.0,
            &self.client.1,
        )
    }

    fn server(&self, profile: Profile) -> Result<Endpoint, Error> {
        Endpoint::new(
            Role::Server,
            profile,
            "client.invalid",
            &self.root.0,
            &self.server.0,
            &self.server.1,
        )
    }
}

fn exchange(client: Endpoint, server: Endpoint) -> Result<(), Error> {
    let (a, b) = channel();
    let (c, d) = channel();
    let expected = ("TLSv1.3", server.profile.suite());
    let handle = std::thread::spawn(move || {
        let mut tls = server.handshake(Pipe(a, d, Cursor::default()))?;
        assert_eq!(tls.negotiated(), expected);
        tls.write_all(&[1]).map_err(|_| Error::Rejected)
    });
    // TLS 1.3 客户端握手可早于服务端验完客户端证书，需等对端确认。
    let result = client
        .handshake(Pipe(c, b, Cursor::default()))
        .and_then(|mut tls| {
            assert_eq!(tls.negotiated(), expected);
            let mut reply = [0];
            tls.read_exact(&mut reply).map_err(|_| Error::Rejected)?;
            assert_eq!(reply, [1]);
            Ok(())
        });
    handle.join().unwrap()?;
    result
}

#[test]
fn requires_the_selected_profile_on_both_ends() -> Result<(), Error> {
    let regular = Pair::new(false)?;
    let gm = Pair::new(true)?;
    let aes = Profile::Aes128GcmSha256;
    exchange(regular.client(aes)?, regular.server(aes)?)?;
    for profile in [Profile::Sm4GcmSm3, Profile::Sm4CcmSm3] {
        exchange(gm.client(profile)?, gm.server(profile)?)?;
        assert_eq!(
            exchange(gm.client(profile)?, regular.server(aes)?),
            Err(Error::Rejected)
        );
    }
    assert_eq!(
        exchange(
            gm.client(Profile::Sm4GcmSm3)?,
            gm.server(Profile::Sm4CcmSm3)?
        ),
        Err(Error::Rejected)
    );
    Ok(())
}

#[test]
fn verifies_trust_names_usage_and_expiry() -> Result<(), Error> {
    let pair = Pair::new(true)?;
    let profile = Profile::Sm4GcmSm3;
    let other = issue(4, "root.invalid", None, Role::Server, true, false)?;
    let client = |name: &str, root: &Id, id: &Id| {
        Endpoint::new(Role::Client, profile, name, &root.0, &id.0, &id.1)
    };
    let name = "server.invalid";
    for invalid in ["", "*.invalid", ".invalid", "127.0.0.1", "x\0.invalid"] {
        assert!(matches!(
            client(invalid, &pair.root, &pair.client),
            Err(Error::InvalidPolicy)
        ));
    }
    assert!(matches!(
        client(name, &pair.root, &pair.server),
        Err(Error::Rejected)
    ));
    let expired = issue(
        5,
        "client.invalid",
        Some(&pair.root),
        Role::Client,
        true,
        true,
    )?;
    for rejected in [
        client("wrong.invalid", &pair.root, &pair.client)?,
        client(name, &other, &pair.client)?,
        client(name, &pair.root, &expired)?,
    ] {
        assert_eq!(
            exchange(rejected, pair.server(profile)?),
            Err(Error::Rejected)
        );
    }
    Ok(())
}
