//! 渠道核准范围。批准原件和实际生效范围须由宿主独立取得，不能由候选计划自报。
//! 编号指受信登记中的不可变原件。规则内容、日期有效性和登记来源由宿主核实。
use super::update::{Launch, Refusal, Release, Scope};
use std::collections::{BTreeMap, BTreeSet};
use std::num::{NonZeroU32, NonZeroU64};

/// scope 固定应用、发行渠道、信任域和目标端。宿主包固定引擎、工厂和系统声明。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Basis {
    pub scope: Scope,
    pub release: Release,
    pub host_package: [u8; 32],
    pub region: NonZeroU64,
    pub rules: NonZeroU64,
    pub review_day: NonZeroU32,
    pub approval: NonZeroU64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Source {
    Flag(NonZeroU64),
    Configuration(NonZeroU64),
    ServicePolicy(NonZeroU64),
}

/// 保留一项入口的完整组合。不能把分别获准的触发条件、调用和人群拼在一起。
/// presentation 包含文案、布局和必要信息的可达性。sources 按来源登记实际采用的修订。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Behavior {
    pub triggers: NonZeroU64,
    pub reachable_calls: NonZeroU64,
    pub audience: NonZeroU64,
    pub presentation: NonZeroU64,
    pub sources: BTreeMap<Source, NonZeroU64>,
}

pub struct Approval {
    pub basis: Basis,
    pub frozen: BTreeSet<Source>,
    /// 键为原入口，值为该入口获准的全部组合。共用条件必须在每个受影响的入口登记。
    pub entries: BTreeMap<NonZeroU64, Vec<Behavior>>,
}

/// 同一时刻的完整入口集合，包括不受远程开关影响的入口。
#[derive(Eq, PartialEq)]
pub struct Selection {
    pub basis: Basis,
    pub revision: NonZeroU64,
    pub entries: BTreeMap<NonZeroU64, Behavior>,
}

impl Approval {
    /// 可用于宿主处理 Check::Channel。没有远程核准时只提供随包原件的批准范围。
    pub fn check(&self, scope: Scope, release: Release, actual: &Selection) -> Result<(), Refusal> {
        if self.basis.scope != scope || self.basis.release != release {
            return Err(Refusal::Ineligible);
        }
        self.compare(actual, None)
    }

    fn compare(&self, actual: &Selection, previous: Option<&Selection>) -> Result<(), Refusal> {
        if self.basis != actual.basis {
            return Err(Refusal::Ineligible);
        }
        if self.entries.is_empty() || actual.entries.len() < self.entries.len() {
            return Err(Refusal::Unknown);
        }
        // 先核齐每个共享来源的修订，避免凭先遇到的未批准项跳过回退版本。
        let mut revisions = BTreeMap::new();
        for next in actual.entries.values() {
            for (&source, &value) in &next.sources {
                if revisions
                    .insert(source, value)
                    .is_some_and(|old| old != value)
                {
                    return Err(Refusal::Unknown);
                }
            }
        }
        for (entry, next) in &actual.entries {
            let allowed = self.entries.get(entry).ok_or(Refusal::Ineligible)?;
            if let Some(previous) = previous {
                let old = previous.entries.get(entry).ok_or(Refusal::Unknown)?;
                if old == next {
                    continue;
                }
                if old
                    .sources
                    .keys()
                    .chain(next.sources.keys())
                    .any(|s| self.frozen.contains(s) && old.sources.get(s) != next.sources.get(s))
                {
                    return Err(Refusal::Ineligible);
                }
            }
            if !allowed.contains(next) {
                return Err(Refusal::Ineligible);
            }
        }
        Ok(())
    }
}

/// 每次启动重新取得有效批准。更换批准或撤销资格时，宿主须先停止相关入口。
pub struct Session<'a> {
    launch: Launch,
    approval: &'a Approval,
    current: Selection,
}

impl<'a> Session<'a> {
    pub fn start(
        launch: Launch,
        approval: &'a Approval,
        actual: Selection,
    ) -> Result<Self, Refusal> {
        approval.check(launch.scope, launch.release, &actual)?;
        Ok(Self {
            launch,
            approval,
            current: actual,
        })
    }

    pub fn current(&self) -> &Selection {
        &self.current
    }

    /// 核对本次启动已采用的完整选择。交付前还须在同一受信时点调用 [State::current](super::update::State::current)。
    #[must_use]
    pub fn matches(&self, launch: Launch, actual: &Selection) -> bool {
        self.launch == launch && &self.current == actual
    }

    /// 宿主在同一启动内串行提交。拒绝时不得采用新设置，旧设置失效则停用受影响的入口。
    /// 只有变化的行为需要重新匹配批准组合。该核对不授予业务操作权限。
    pub fn replace(
        &mut self,
        launch: Launch,
        base: NonZeroU64,
        next: Selection,
    ) -> Result<(), Refusal> {
        if launch != self.launch || self.current.revision != base || next.revision <= base {
            return Err(Refusal::Ineligible);
        }
        self.approval.compare(&next, Some(&self.current))?;
        self.current = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::Target;

    #[test]
    fn selection_changes_together_and_frozen_sources_wait_for_restart() {
        let id = |v| NonZeroU64::new(v).unwrap();
        let scope = Scope {
            namespace: [1; 32],
            target: Target::Linux,
        };
        let release = Release {
            serial: id(1),
            manifest_sha256: [2; 32],
        };
        let launch = Launch {
            scope,
            release,
            generation: id(1),
            window: id(1),
        };
        let basis = Basis {
            scope,
            release,
            host_package: [3; 32],
            region: id(1),
            rules: id(2),
            review_day: NonZeroU32::MIN,
            approval: id(3),
        };
        let config = Source::Configuration(id(1));
        let behavior = |flag, version| Behavior {
            triggers: id(1),
            reachable_calls: id(2),
            audience: id(flag),
            presentation: id(3),
            sources: BTreeMap::from([(Source::Flag(id(1)), id(flag)), (config, id(version))]),
        };
        let variants = vec![behavior(1, 1), behavior(2, 1), behavior(2, 2)];
        let review = Approval {
            basis,
            frozen: BTreeSet::from([config]),
            entries: BTreeMap::from([(id(1), variants.clone()), (id(2), variants)]),
        };
        let select = |a, b, version| Selection {
            basis,
            revision: id(2),
            entries: BTreeMap::from([(id(1), behavior(a, version)), (id(2), behavior(b, version))]),
        };
        for (a, b) in [(3, 1), (1, 3)] {
            assert_eq!(
                review.check(scope, release, &select(a, b, 1)),
                Err(Refusal::Unknown)
            );
        }
        assert_eq!(
            review.check(scope, release, &select(3, 3, 1)),
            Err(Refusal::Ineligible)
        );
        let mut current = Session::start(
            launch,
            &review,
            Selection {
                revision: id(1),
                ..select(1, 1, 1)
            },
        )
        .unwrap();
        assert_eq!(
            current.replace(launch, id(1), select(2, 1, 1)),
            Err(Refusal::Unknown)
        );
        assert_eq!(
            current.replace(launch, id(1), select(2, 2, 2)),
            Err(Refusal::Ineligible)
        );
        let mut mixed = select(1, 1, 1);
        mixed.entries.get_mut(&id(1)).unwrap().audience = id(2);
        assert_eq!(
            current.replace(launch, id(1), mixed),
            Err(Refusal::Ineligible)
        );
        current.replace(launch, id(1), select(2, 2, 1)).unwrap();
        assert_eq!(current.current().revision, id(2));
        let actual = select(2, 2, 1);
        assert!(current.matches(launch, &actual));
        // 相同修订下另一个获准组合也不能替代本次选择。
        let other = select(1, 1, 1);
        review.check(scope, release, &other).unwrap();
        assert!(!current.matches(launch, &other));
        let mut changed = select(2, 2, 1);
        changed.revision = id(3);
        assert!(!current.matches(launch, &changed));
        changed.revision = actual.revision;
        changed.basis.approval = id(4);
        assert!(!current.matches(launch, &changed));
        let other_window = Launch {
            window: id(2),
            ..launch
        };
        assert!(!current.matches(other_window, &actual));
        let next = Launch {
            generation: id(2),
            ..launch
        };
        assert!(!current.matches(next, &actual));
        assert!(Session::start(next, &review, select(2, 2, 2)).is_ok());
    }
}
