use super::ApiPlan;
use sha2::{Digest, Sha256};
use std::fmt::Write;

/// 依照同版类型的声明顺序序列化为紧凑 JSON，再计算小写十六进制摘要。
pub fn digest(value: &impl serde::Serialize) -> Result<String, String> {
    digest_bytes(&serde_json::to_vec(value).map_err(|e| e.to_string())?)
}

/// 对原件直接计算摘要，不改变空白、字段顺序或数字表示。
pub fn digest_bytes(bytes: &[u8]) -> Result<String, String> {
    let mut id = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(id, "{byte:02x}").map_err(|e| e.to_string())?;
    }
    Ok(id)
}

impl ApiPlan {
    /// 计算时保留 buildId 字段并将值置空。避免复制整份计划，失败也恢复原值。
    pub fn compute_build_id(&mut self) -> Result<String, String> {
        let saved = std::mem::take(&mut self.build_id);
        let calculated = digest(self);
        self.build_id = saved;
        calculated
    }

    /// 内容一致后，服务还须与受信配置中独立核准的构建身份比对。
    pub fn verify_build_id(&mut self) -> Result<(), String> {
        if self.build_id.is_empty() || self.compute_build_id()? != self.build_id {
            return Err("计划与 buildId 不匹配".into());
        }
        Ok(())
    }
}
