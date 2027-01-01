//! 宿主独立绑定本次构建任务与当前批准。批准依据不进入客户端合同。
pub(super) mod receipt;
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
    fn valid_at(&self, now: SystemTime) -> bool {
        !self.authentication_domain.trim().is_empty()
            && !self.environment.trim().is_empty()
            && !self.revision.trim().is_empty()
            && self.valid_from <= now
            && now < self.expires_at
    }

    fn check(&self, current: Option<Self>, now: SystemTime) -> Result<(), Failure> {
        if current.as_ref() != Some(self) || !self.valid_at(now) {
            return Err(Failure::configuration(
                "无法确认当前投影批准仍有效且与本次任务一致",
            ));
        }
        Ok(())
    }

    /// 宿主从原安装实例取出批准快照和不可复用的代次，不能从新票据或客户端取值。
    /// 每次 current 都须一起重取现行批准和安装代次，撤销或无法确认时返回 None。
    /// 在可信时钟下只准备未对外可见的内容。宿主仍须在交付时原子核准该代次。
    pub fn with_installation<T>(
        &self,
        generation: &str,
        mut current: impl FnMut() -> Option<(Self, String)>,
        prepare: impl FnOnce() -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        let mut verify = || {
            let approval = current()
                .filter(|(_, active)| !generation.trim().is_empty() && active == generation)
                .map(|(approval, _)| approval);
            self.check(approval, SystemTime::now())
        };
        verify()?;
        let result = prepare()?;
        verify()?;
        Ok(result)
    }

    pub(super) fn check_digest(&self, bytes: &[u8]) -> Result<(), Failure> {
        if self.scope_sha256 != <[u8; 32]>::from(Sha256::digest(bytes)) {
            return Err(Failure::configuration("批准范围原件摘要不符"));
        }
        Ok(())
    }

    pub(crate) fn scope(&self, bytes: &[u8]) -> Result<Scope, Failure> {
        self.check_digest(bytes)?;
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

    pub(super) fn approval() -> Approval {
        Approval {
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
        }
    }

    #[test]
    fn old_installation_cannot_use_a_new_approval_or_generation() {
        let mut original = approval();
        original.expires_at = SystemTime::now() + Duration::from_secs(600);
        let mut reissued = original.clone();
        reissued.revision = "2".into();
        let active = Some((original.clone(), "first".to_owned()));
        let replacement = Some((reissued.clone(), "second".to_owned()));
        for invalid in [
            None,
            Some((original.clone(), "second".into())),
            Some((reissued.clone(), "first".into())),
            replacement.clone(),
        ] {
            assert!(
                original
                    .with_installation::<()>(
                        "first",
                        || invalid.clone(),
                        || unreachable!("旧绑定不得开始准备内容")
                    )
                    .is_err()
            );
            let mut snapshots = [active.clone(), invalid].into_iter();
            assert!(
                original
                    .with_installation("first", || snapshots.next().unwrap(), || Ok(()))
                    .is_err()
            );
        }
        assert_eq!(
            reissued
                .with_installation("second", || replacement.clone(), || Ok(42))
                .unwrap(),
            42
        );
    }

    #[test]
    fn unchanged_revision_requires_the_same_live_approval() {
        let expected = approval();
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
