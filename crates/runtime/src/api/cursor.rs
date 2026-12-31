//! 当前查询计划只有固定条件和唯一父键排序。构建身份随条件或排序改变。
//! 每条服务端授权独立持有随机密钥，游标不能换身份、跨操作、跨构建或跨重启使用。
use base64::prelude::{BASE64_URL_SAFE_NO_PAD as BASE64, Engine};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use std::sync::OnceLock;
use uuid::Uuid;

use super::{Error, Result};

#[derive(Default)]
pub struct CursorKey(OnceLock<[u8; 32]>);

impl CursorKey {
    fn signer(&self, build: &str, operation: &str, key: Uuid) -> Result<Hmac<Sha256>> {
        if self.0.get().is_none() {
            let mut random = [0; 32];
            getrandom::fill(&mut random).map_err(|_| Error::Database)?;
            // 并发首次访问时所有调用共用先写入的密钥。
            self.0.get_or_init(|| random);
        }
        let mut mac = Hmac::<Sha256>::new_from_slice(self.0.get().ok_or(Error::Plan)?)
            .map_err(|_| Error::Plan)?;
        mac.update(build.as_bytes());
        mac.update(&[0]);
        mac.update(operation.as_bytes());
        mac.update(key.as_bytes());
        Ok(mac)
    }

    pub fn encode(&self, build: &str, operation: &str, last: Uuid) -> Result<String> {
        let tag = self.signer(build, operation, last)?.finalize().into_bytes();
        let mut bytes = [0; 48];
        bytes[..16].copy_from_slice(last.as_bytes());
        bytes[16..].copy_from_slice(&tag);
        Ok(BASE64.encode(bytes))
    }

    pub fn decode(&self, build: &str, operation: &str, cursor: &str) -> Result<Uuid> {
        if cursor.len() != 64 {
            return Err(Error::Input);
        }
        let bytes = BASE64.decode(cursor).map_err(|_| Error::Input)?;
        let (key, tag) = bytes.split_at(16);
        let last = Uuid::from_slice(key).map_err(|_| Error::Input)?;
        self.signer(build, operation, last)?
            .verify_slice(tag)
            .map_err(|_| Error::Input)?;
        Ok(last)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn binds_position_to_build_operation_and_grant() {
        let grant = CursorKey::default();
        let key = Uuid::new_v4();
        let token = grant.encode("build", "operation", key).unwrap();
        assert_eq!(grant.decode("build", "operation", &token), Ok(key));
        assert!(grant.decode("other", "operation", &token).is_err());
        assert!(grant.decode("build", "other", &token).is_err());
        assert!(
            CursorKey::default()
                .decode("build", "operation", &token)
                .is_err()
        );
        let mut bytes = BASE64.decode(&token).unwrap();
        bytes[0] ^= 1;
        assert!(
            grant
                .decode("build", "operation", &BASE64.encode(bytes))
                .is_err()
        );
    }
}
