//! 原生计划的受控切换。每次只返回下一份记录，不写盘或激活。
//! 宿主按命名空间独占写入，按原 revision 原子持久化后才能采用结果。
//! 核准依据须保持有效直到原子提交，只有已提交的启动才能交付窗口。
//! 提交未确认先重读。快照本身不提供鉴权、防回滚、进程存活或文件保护。
use super::{Admitted, Failure, Installation, Reason, Target, image::Pin};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU64;

mod record;
pub use record::State;
#[cfg(test)]
mod tests;

/// 安装方为应用、发行渠道和信任域固定的命名空间，不从候选取得。
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Scope {
    pub namespace: [u8; 32],
    pub target: Target,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Release {
    pub serial: NonZeroU64,
    pub manifest_sha256: [u8; 32],
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Launch {
    pub scope: Scope,
    pub release: Release,
    pub generation: NonZeroU64,
    /// 当前命名空间内的窗口实例，重建不得复用。
    pub window: NonZeroU64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum Signal {
    RootMounted,
    FirstFrame,
    AfterFrame,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum Phase {
    Waiting(Signal),
    /// 重开此前已确认健康的版本，仍须由新窗口完成三步确认。
    Restarting(Signal),
    Healthy,
    Recovery,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum Fault {
    Interrupted,
    Corrupt,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Switch {
    Bundled,
    Upgrade,
    Restart,
    Recover(Launch, Fault),
}

/// 所有检查按同一受信记录的 scope、revision、原启动和具体对象即时进行。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Check {
    /// 比对渠道、地区、规则、核准基线及此时实际生效的开关和策略。
    Channel(Release),
    /// 核命名空间、签名、序号、摘要、有效期与撤销。内嵌版本按随包信任核查。
    Authentic(Release),
    /// 全部资源和精确依赖可靠落盘并受保护。
    Stored(Release),
    /// 安全冷启动，前一会话已停；恢复还须确认原启动中断或损坏。
    Exclusive(Switch),
    /// 原身份分区、未决原键、核对依据和获准草稿可持久隔离。
    Preserve(Switch),
    /// 升级时核实旧版的恢复合同和保留资格。只保留依赖，不分配窗口或启动旧版。
    Retain(Release),
    /// 核目标合同、当前资格和恢复边界。缺只读能力时保留隔离，绝不重发。
    Destination(Switch, Launch),
    /// 本次真实窗口依次确认挂载、候选首帧和帧后主循环。
    Observed(Launch, Signal),
    /// 帧后复核本次启动仍持有同一有效安装、目标合同与交付资格。
    Ready(Launch),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    Ineligible,
    Unknown,
}

impl From<Failure> for Refusal {
    fn from(error: Failure) -> Self {
        match error.reason {
            Reason::Unavailable => Self::Unknown,
            _ => Self::Ineligible,
        }
    }
}

/// 只由受信宿主实现。未核实返回 Unknown，只有明确不合格才跳过回退候选。
pub trait Authority {
    fn check(&self, state: &State, check: Check) -> Result<(), Refusal>;

    /// 从实际文件及独立安装资料再走 native::admit，使用 ? 保留 Unknown。
    /// 不得复用过期的能力快照或用其他版本的图片许可填充本次安装。
    fn load(
        &self,
        scope: Scope,
        release: Release,
        generation: NonZeroU64,
    ) -> Result<(Installation<'_>, Admitted<'_>), Refusal>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidRecord,
    Order,
    Isolated,
    Phase,
    Stale,
    Exhausted,
    Denied(Refusal),
}

impl From<Refusal> for Error {
    fn from(reason: Refusal) -> Self {
        Self::Denied(reason)
    }
}

impl State {
    fn permit(&self, authority: &impl Authority, release: Release) -> Result<(), Refusal> {
        authority.check(self, Check::Channel(release))?;
        authority.check(self, Check::Authentic(release))
    }

    fn verify(
        &self,
        authority: &impl Authority,
        release: Release,
        generation: NonZeroU64,
        before_open: Option<Check>,
    ) -> Result<Option<Pin>, Refusal> {
        self.permit(authority, release)?;
        authority.check(self, Check::Stored(release))?;
        let (current, plan) = authority.load(self.scope(), release, generation)?;
        if current.host.target != self.scope().target
            || current.generation != generation
            || current.manifest_sha256 != release.manifest_sha256
            || !self.allows_image(release, plan.image_pin)
        {
            return Err(Refusal::Ineligible);
        }
        if let Some(check) = before_open {
            authority.check(self, check)?;
        }
        plan.open(&current, 1)?;
        Ok(plan.image_pin)
    }

    /// 首次安装专用。已安装但记录缺失、损坏或来源不明时不得重新初始化。
    pub fn bundled(
        scope: Scope,
        release: Release,
        window: NonZeroU64,
        authority: &impl Authority,
    ) -> Result<Self, Error> {
        let initial = Self::initial(scope, release);
        initial.switch(Switch::Bundled, window, authority)
    }

    /// 先持久化最高受理序号，再下载。同号同摘要只续办，不能复活已隔离的内容。
    pub fn accept(&self, release: Release, authority: &impl Authority) -> Result<Self, Error> {
        self.permit(authority, release)?;
        if self.isolated(release) {
            return Err(Error::Isolated);
        }
        let highest = self.highest();
        if release == highest {
            return Ok(self.clone());
        }
        if release.serial <= highest.serial {
            return Err(Error::Order);
        }
        let mut next = self.advance()?;
        next.record.highest = release;
        next.record.staged = None;
        next.retain_images();
        Ok(next)
    }

    pub fn stage(&self, release: Release, authority: &impl Authority) -> Result<Self, Error> {
        if release != self.highest() || self.active().is_some_and(|a| a.release == release) {
            return Err(Error::Stale);
        }
        if self.isolated(release) {
            return Err(Error::Isolated);
        }
        let mut next = self.advance()?;
        let pin = self.verify(authority, release, next.generation(), None)?;
        next.record.staged = Some(release);
        next.pin_image(release, pin);
        Ok(next)
    }

    /// 激活只允许在下一次安全冷启动。暂存不改变现有会话。
    pub fn activate(&self, window: NonZeroU64, authority: &impl Authority) -> Result<Self, Error> {
        if self.staged() != Some(self.highest())
            || !matches!(self.phase(), Phase::Healthy | Phase::Recovery)
        {
            return Err(Error::Phase);
        }
        self.switch(Switch::Upgrade, window, authority)
    }

    /// 以新窗口冷启动当前健康版。原 Launch 只作历史依据，不能沿用其健康信号。
    pub fn restart(&self, window: NonZeroU64, authority: &impl Authority) -> Result<Self, Error> {
        if self.phase() != Phase::Healthy {
            return Err(Error::Phase);
        }
        self.switch(Switch::Restart, window, authority)
    }

    /// 发现损坏时先停相关入口。故障经独占方确认后，顺序尝试保留版和内嵌版。
    /// 全部明确不合格时进入 Recovery。未知时不得继续运行或推定已回退。
    pub fn recover(
        &self,
        failed: Launch,
        fault: Fault,
        window: NonZeroU64,
        authority: &impl Authority,
    ) -> Result<Self, Error> {
        if Some(failed) != self.active() {
            return Err(Error::Stale);
        }
        if fault == Fault::Interrupted {
            match self.phase() {
                // 同版重开中断不证明版本损坏。核实旧窗口停止后另分配一次启动。
                Phase::Restarting(_) => return self.switch(Switch::Restart, window, authority),
                Phase::Waiting(_) => {}
                _ => return Err(Error::Phase),
            }
        }
        self.switch(Switch::Recover(failed, fault), window, authority)
    }

    // 现用版优先，其次是上次保留版。未知时不能丢弃任一旧引用。
    fn select_rollback(
        &self,
        target: Release,
        generation: NonZeroU64,
        authority: &impl Authority,
    ) -> Result<Option<Release>, Refusal> {
        let previous = [self.active().map(|l| l.release), self.rollback()];
        for old in previous.into_iter().flatten() {
            if old.manifest_sha256 == target.manifest_sha256 {
                continue;
            }
            match self.verify(authority, old, generation, Some(Check::Retain(old))) {
                Ok(_) => return Ok(Some(old)),
                Err(Refusal::Ineligible) => continue,
                Err(Refusal::Unknown) => return Err(Refusal::Unknown),
            }
        }
        Ok(None)
    }

    fn switch(
        &self,
        action: Switch,
        window: NonZeroU64,
        authority: &impl Authority,
    ) -> Result<Self, Error> {
        authority.check(self, Check::Exclusive(action))?;
        // 已结束且不在记录中的窗口，仍由宿主保证编号不再分配。
        if self.active().is_some_and(|a| a.window == window)
            || self.quarantine().iter().any(|(a, _)| a.window == window)
        {
            return Err(Error::Stale);
        }
        authority.check(self, Check::Preserve(action))?;
        let mut next = self.advance()?;
        let recovering = matches!(action, Switch::Recover(..));
        let candidates = match action {
            Switch::Restart => [Some(self.active().ok_or(Error::Phase)?.release), None],
            Switch::Recover(failed, fault) => {
                next.isolate(failed, fault)?;
                [
                    self.rollback(),
                    Some(self.embedded()).filter(|r| Some(*r) != self.rollback()),
                ]
            }
            Switch::Bundled | Switch::Upgrade => [Some(self.highest()), None],
        };
        for release in candidates.into_iter().flatten() {
            if next.isolated(release) {
                continue;
            }
            let launch = Launch {
                scope: self.scope(),
                release,
                generation: next.generation(),
                window,
            };
            let pin = match self.verify(
                authority,
                release,
                launch.generation,
                Some(Check::Destination(action, launch)),
            ) {
                Err(Refusal::Ineligible) if recovering => continue,
                Err(e) => return Err(e.into()),
                Ok(pin) => pin,
            };
            if action == Switch::Upgrade {
                next.record.staged = None;
                next.record.rollback =
                    self.select_rollback(release, launch.generation, authority)?;
            }
            next.record.active = Some(launch);
            next.pin_image(release, pin);
            next.record.phase = if action == Switch::Restart {
                Phase::Restarting(Signal::RootMounted)
            } else {
                Phase::Waiting(Signal::RootMounted)
            };
            return Ok(next);
        }
        if recovering {
            next.retain_images();
            Ok(next)
        } else {
            Err(Error::Isolated)
        }
    }

    /// 重开受信记录或交付前核当前健康启动。不能凭曾经成功的信号推定仍然获准。
    pub fn current(&self, launch: Launch, authority: &impl Authority) -> Result<(), Error> {
        if self.active() != Some(launch) {
            return Err(Error::Stale);
        }
        if self.phase() != Phase::Healthy {
            return Err(Error::Phase);
        }
        self.verify(
            authority,
            launch.release,
            launch.generation,
            Some(Check::Ready(launch)),
        )?;
        Ok(())
    }

    /// 只有最后一步已原子持久化才可解除探测期限制。业务权限仍须逐次核对。
    pub fn health(
        &self,
        launch: Launch,
        signal: Signal,
        authority: &impl Authority,
    ) -> Result<Self, Error> {
        let phase = self.health_phase(launch, signal)?;
        authority.check(self, Check::Observed(launch, signal))?;
        let mut next = self.advance()?;
        if phase == Phase::Healthy {
            self.verify(
                authority,
                launch.release,
                launch.generation,
                Some(Check::Ready(launch)),
            )?;
        }
        next.record.phase = phase;
        Ok(next)
    }

    // 只比较已由受信宿主调用 health 得到的原件。不得经此入口生成或批准新记录。
    #[cfg(target_os = "macos")]
    pub(crate) fn matches_health(
        &self,
        launch: Launch,
        signal: Signal,
        encoded: &[u8],
    ) -> Result<bool, Error> {
        let phase = self.health_phase(launch, signal)?;
        let mut expected = self.advance()?;
        expected.record.phase = phase;
        Ok(expected.encode()? == encoded)
    }

    fn health_phase(&self, launch: Launch, signal: Signal) -> Result<Phase, Error> {
        if self.active() != Some(launch) {
            return Err(Error::Stale);
        }
        let waiting = match self.phase() {
            Phase::Waiting(expected) if expected == signal => Phase::Waiting,
            Phase::Restarting(expected) if expected == signal => Phase::Restarting,
            _ => return Err(Error::Phase),
        };
        Ok(match signal {
            Signal::RootMounted => waiting(Signal::FirstFrame),
            Signal::FirstFrame => waiting(Signal::AfterFrame),
            Signal::AfterFrame => Phase::Healthy,
        })
    }
}
