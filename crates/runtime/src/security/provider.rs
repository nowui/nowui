#![forbid(unsafe_code)]

use super::{Error, Result};
use openssl::{
    cipher::Cipher,
    cipher_ctx::CipherCtx,
    hash::MessageDigest,
    md::Md,
    md_ctx::MdCtx,
    pkey::{Id, PKey, Private, Public},
    pkey_ctx::PkeyCtx,
    provider::Provider,
    rand::{rand_bytes, rand_priv_bytes},
    sign::{Signer, Verifier},
};
use zeroize::Zeroizing;

pub(crate) struct OpenSslProvider {
    cipher: Cipher,
    digest: Md,
    _provider: Provider,
}

pub(super) struct LookupKey(PKey<Private>);
pub(crate) struct ProtectionKey(Box<Zeroizing<[u8; 16]>>);
pub(crate) struct SigningKey(PKey<Private>);
pub(crate) struct VerificationKey(PKey<Public>);

pub(crate) struct Sealed {
    pub(crate) nonce: [u8; 12],
    pub(crate) ciphertext: Vec<u8>,
    pub(crate) tag: [u8; 16],
}

pub(crate) struct Plaintext(Zeroizing<Vec<u8>>);

impl AsRef<[u8]> for Plaintext {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

// 本机使用 OpenSSL 4.0 非 TLS 的 SM2 默认标识 1234567812345678。
// 当前安全绑定不能显式指定标识。旧版默认空标识，不尝试换标识重验。
fn signing_profile(version: i64) -> Result<()> {
    if !(0x4000_0000..0x4010_0000).contains(&version) {
        return Err(Error::Unavailable);
    }
    Ok(())
}

// EVP 的单次更新长度以 int 传递。空消息允许，保护上下文不可省略。
fn check(context: &[u8], data: &[u8]) -> Result<()> {
    if context.is_empty() || context.len() > i32::MAX as usize || data.len() > i32::MAX as usize {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

// 固定宽度长度前缀阻止上下文末尾和正文开头的字节互借。
fn signed_parts(
    context: &[u8],
    message: &[u8],
    mut update: impl FnMut(&[u8]) -> std::result::Result<(), openssl::error::ErrorStack>,
) -> Result<()> {
    update(&(context.len() as u64).to_be_bytes())?;
    update(context)?;
    update(message)?;
    Ok(())
}

impl OpenSslProvider {
    pub(crate) fn new() -> Result<Self> {
        let provider = Provider::load(None, "default")?;
        let cipher = Cipher::fetch(None, "SM4-GCM", Some("provider=default"))?;
        let digest = Md::fetch(None, "SM3", Some("provider=default"))?;
        if cipher.key_length() != 16 || cipher.iv_length() != 12 || digest.size() != 32 {
            return Err(Error::Unavailable);
        }
        Ok(Self {
            cipher,
            digest,
            _provider: provider,
        })
    }

    pub(crate) fn generate_protection_key(&self) -> Result<ProtectionKey> {
        let mut key = ProtectionKey(Box::new(Zeroizing::new([0; 16])));
        rand_priv_bytes(&mut key.0[..])?;
        Ok(key)
    }

    pub(super) fn generate_lookup_key(&self) -> Result<LookupKey> {
        let mut secret = Zeroizing::new([0; 32]);
        rand_priv_bytes(&mut secret[..])?;
        Ok(LookupKey(PKey::hmac(&secret[..])?))
    }

    pub(super) fn lookup(
        &self,
        key: &LookupKey,
        context: &[u8],
        encoded: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>> {
        check(context, encoded)?;
        let mut mac = Signer::new(MessageDigest::sm3(), &key.0)?;
        signed_parts(context, encoded, |part| mac.update(part))?;
        let mut tag = Zeroizing::new([0; 32]);
        if mac.sign(&mut tag[..])? != tag.len() {
            return Err(Error::Unavailable);
        }
        Ok(tag)
    }

    pub(crate) fn generate_signing_pair(&self) -> Result<(SigningKey, VerificationKey)> {
        signing_profile(openssl::version::number())?;
        let mut ctx = PkeyCtx::new_id(Id::SM2)?;
        ctx.keygen_init()?;
        let key = ctx.keygen()?;
        if key.id() != Id::SM2 {
            return Err(Error::Unavailable);
        }
        let public = PKey::public_key_from_der(&key.public_key_to_der()?)?;
        Ok((SigningKey(key), VerificationKey(public)))
    }

    pub(crate) fn seal(
        &self,
        key: &ProtectionKey,
        context: &[u8],
        message: &[u8],
    ) -> Result<Sealed> {
        check(context, message)?;
        let mut nonce = [0; 12];
        rand_bytes(&mut nonce)?;
        let mut ctx = CipherCtx::new()?;
        ctx.encrypt_init(Some(&self.cipher), Some(&key.0[..]), Some(&nonce))?;
        ctx.cipher_update(context, None)?;
        let mut ciphertext = Vec::new();
        ctx.cipher_update_vec(message, &mut ciphertext)?;
        ctx.cipher_final_vec(&mut ciphertext)?;
        let mut tag = [0; 16];
        ctx.tag(&mut tag)?;
        Ok(Sealed {
            nonce,
            ciphertext,
            tag,
        })
    }

    pub(crate) fn open(
        &self,
        key: &ProtectionKey,
        context: &[u8],
        sealed: &Sealed,
    ) -> Result<Plaintext> {
        check(context, &sealed.ciphertext)?;
        let mut ctx = CipherCtx::new()?;
        ctx.decrypt_init(Some(&self.cipher), Some(&key.0[..]), Some(&sealed.nonce))?;
        ctx.cipher_update(context, None)?;
        ctx.set_tag(&sealed.tag)?;
        // 预先分配，认证完成前不截短、不重新分配、不交付中间明文。
        let mut data = Plaintext(Zeroizing::new(vec![
            0;
            sealed.ciphertext.len()
                + ctx.block_size()
        ]));
        let written = ctx.cipher_update(&sealed.ciphertext, Some(&mut data.0))?;
        let tail = ctx
            .cipher_final(&mut data.0[written..])
            .map_err(|_| Error::Rejected)?;
        if written + tail != sealed.ciphertext.len() {
            return Err(Error::Rejected);
        }
        data.0.truncate(written + tail);
        Ok(data)
    }

    pub(crate) fn digest(&self, data: &[u8]) -> Result<[u8; 32]> {
        let mut ctx = MdCtx::new()?;
        ctx.digest_init(&self.digest)?;
        ctx.digest_update(data)?;
        let mut result = [0; 32];
        if ctx.digest_final(&mut result)? != result.len() {
            return Err(Error::Unavailable);
        }
        Ok(result)
    }

    pub(crate) fn sign(&self, key: &SigningKey, context: &[u8], message: &[u8]) -> Result<Vec<u8>> {
        check(context, message)?;
        let mut signer = Signer::new(MessageDigest::sm3(), &key.0)?;
        signed_parts(context, message, |part| signer.update(part))?;
        Ok(signer.sign_to_vec()?)
    }

    pub(crate) fn verify(
        &self,
        key: &VerificationKey,
        context: &[u8],
        message: &[u8],
        signature: &[u8],
    ) -> Result<()> {
        check(context, message)?;
        if signature.is_empty() || signature.len() > key.0.size() {
            return Err(Error::Rejected);
        }
        let mut verifier = Verifier::new(MessageDigest::sm3(), &key.0)?;
        signed_parts(context, message, |part| verifier.update(part))?;
        if !verifier.verify(signature)? {
            return Err(Error::Rejected);
        }
        Ok(())
    }
}

#[test]
fn signing_does_not_guess_another_library_versions_identifier() {
    assert_eq!(signing_profile(0x3000_0000), Err(Error::Unavailable));
    assert_eq!(signing_profile(0x4000_0030), Ok(()));
    assert_eq!(signing_profile(0x4010_0000), Err(Error::Unavailable));
}
