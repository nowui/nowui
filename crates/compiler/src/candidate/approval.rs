//! 宿主独立绑定本次构建任务与当前批准。批准依据不进入客户端合同。
use super::{Scope, Target, project};
use crate::{Failure, read_plan};
use sha2::{Digest, Sha256};
use std::time::SystemTime;

/// 由宿主可信来源提供，不能从候选或调用方提交的范围推导。
/// 撤销后重新批准必须使用新的修订，即使范围原件逐字相同。
#[derive(Clone, PartialEq)]
pub struct Approval {
    pub provider_application_id: String,
    pub authentication_domain: String,
    pub environment: String,
    pub consumer_project_id: String,
    pub target: Target,
    pub build_id: String,
    /// 对批准范围的原始字节计算，包含空白和尾部换行。
    pub scope_sha256: [u8; 32],
    pub revision: String,
    pub valid_from: SystemTime,
    pub expires_at: SystemTime,
}

impl Approval {
    fn check(&self, current: Option<Self>, now: SystemTime) -> Result<(), Failure> {
        if current.as_ref() != Some(self)
            || self.authentication_domain.trim().is_empty()
            || self.environment.trim().is_empty()
            || self.revision.trim().is_empty()
            || now < self.valid_from
            || now >= self.expires_at
        {
            return Err(Failure::configuration(
                "无法确认当前投影批准仍有效且与本次任务一致",
            ));
        }
        Ok(())
    }

    fn scope(&self, bytes: &[u8]) -> Result<Scope, Failure> {
        if self.scope_sha256 != <[u8; 32]>::from(Sha256::digest(bytes)) {
            return Err(Failure::configuration("批准范围原件摘要不符"));
        }
        let scope: Scope = serde_json::from_slice(bytes)
            .map_err(|_| Failure::configuration("批准范围格式无效"))?;
        if self.provider_application_id != scope.provider_application_id
            || self.consumer_project_id != scope.consumer_project_id
            || self.target != scope.target
            || self.build_id != scope.build_id
        {
            return Err(Failure::configuration("批准范围与本次投影任务不一致"));
        }
        Ok(scope)
    }
}

/// 仅生成候选字节。宿主须在可信时钟下运行，每次调用 current 均重取当前批准，
/// 撤销或无法核实时返回 None。真正切换交付版本前仍需重新核准。
pub fn project_approved(
    plan_bytes: &[u8],
    scope_bytes: &[u8],
    expected: &Approval,
    mut current: impl FnMut() -> Option<Approval>,
) -> Result<Vec<u8>, Failure> {
    expected.check(current(), SystemTime::now())?;
    let scope = expected.scope(scope_bytes)?;
    let plan = read_plan(plan_bytes)?;
    let candidate = project(&plan, &scope)?;
    let bytes = serde_json::to_vec(&candidate).map_err(|_| Failure::tool("无法编码候选"))?;
    expected.check(current(), SystemTime::now())?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn unchanged_revision_requires_the_same_live_approval() {
        let expected = Approval {
            provider_application_id: "provider".into(),
            authentication_domain: "domain".into(),
            environment: "environment".into(),
            consumer_project_id: "consumer".into(),
            target: Target::Web,
            build_id: "build".into(),
            scope_sha256: [1; 32],
            revision: "1".into(),
            valid_from: UNIX_EPOCH + Duration::from_secs(1),
            expires_at: UNIX_EPOCH + Duration::from_secs(2),
        };
        let start = expected.valid_from;
        assert!(expected.check(Some(expected.clone()), start).is_ok());
        assert!(expected.check(Some(expected.clone()), UNIX_EPOCH).is_err());
        assert!(
            expected
                .check(Some(expected.clone()), expected.expires_at)
                .is_err()
        );
        assert!(expected.check(None, start).is_err());

        let mut changed = expected.clone();
        changed.environment.push('2');
        assert!(expected.check(Some(changed), start).is_err());
        let mut extended = expected.clone();
        extended.expires_at += Duration::from_secs(1);
        assert!(expected.check(Some(extended), start).is_err());
    }
}
