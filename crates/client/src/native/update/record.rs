use super::*;

const FORMAT: u8 = 1;
const MAX_RECORD: usize = 1024 * 1024;
const MAX_ISOLATED: usize = 1024;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct State {
    pub(super) record: Record,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    format: u8,
    scope: Scope,
    revision: u64,
    embedded: Release,
    pub(super) highest: Release,
    pub(super) staged: Option<Release>,
    pub(super) active: Option<Launch>,
    pub(super) rollback: Option<Release>,
    pub(super) phase: Phase,
    isolated: Vec<(Launch, Fault)>,
    // 仅保留内嵌、活动、回退和暂存版本的受信依据，不写入普通页清单。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    images: Vec<(Release, Pin)>,
}

impl State {
    pub(super) fn initial(scope: Scope, embedded: Release) -> Self {
        Self {
            record: Record {
                format: FORMAT,
                scope,
                revision: 0,
                embedded,
                highest: embedded,
                staged: None,
                active: None,
                rollback: None,
                phase: Phase::Recovery,
                isolated: Vec::new(),
                images: Vec::new(),
            },
        }
    }
    pub fn scope(&self) -> Scope {
        self.record.scope
    }
    pub fn revision(&self) -> u64 {
        self.record.revision
    }
    pub fn embedded(&self) -> Release {
        self.record.embedded
    }
    pub fn highest(&self) -> Release {
        self.record.highest
    }
    pub fn staged(&self) -> Option<Release> {
        self.record.staged
    }
    pub fn active(&self) -> Option<Launch> {
        self.record.active
    }
    pub fn rollback(&self) -> Option<Release> {
        self.record.rollback
    }
    pub fn phase(&self) -> Phase {
        self.record.phase
    }
    pub fn quarantine(&self) -> &[(Launch, Fault)] {
        &self.record.isolated
    }
    pub fn isolated(&self, release: Release) -> bool {
        self.quarantine()
            .iter()
            .any(|(l, _)| l.release.manifest_sha256 == release.manifest_sha256)
    }
    /// 每个引用须保留整个依赖闭包。回收前还须合并其他会话、未决提交和草稿的依赖。
    pub fn retained(&self) -> impl Iterator<Item = Release> {
        [
            Some(self.embedded()),
            self.active().map(|l| l.release),
            self.rollback(),
            self.staged(),
        ]
        .into_iter()
        .flatten()
    }

    // 原记录保留的版本严格匹配。批准代次在同一安装域内不可跨版使用；
    // 超出当前保留集的不可复用性由独立批准方保证。
    pub(super) fn allows_image(&self, release: Release, pin: Option<Pin>) -> bool {
        if self.revision() != 0 && self.retained().any(|r| r == release) {
            self.image_pin(release) == pin
        } else {
            pin.is_none_or(|new| {
                !self
                    .record
                    .images
                    .iter()
                    .any(|(_, p)| p.approval == new.approval)
            })
        }
    }

    fn image_pin(&self, release: Release) -> Option<Pin> {
        self.record
            .images
            .iter()
            .find(|(r, _)| *r == release)
            .map(|(_, p)| *p)
    }

    pub(super) fn pin_image(&mut self, release: Release, pin: Option<Pin>) {
        self.retain_images();
        if let Some(pin) = pin
            && self.image_pin(release).is_none()
        {
            self.record.images.push((release, pin));
        }
    }

    pub(super) fn retain_images(&mut self) {
        if !self.record.images.is_empty() {
            let retained: Vec<_> = self.retained().collect();
            self.record.images.retain(|(r, _)| retained.contains(r));
        }
    }

    pub(super) fn generation(&self) -> NonZeroU64 {
        NonZeroU64::new(self.revision()).expect("advanced revision")
    }
    pub(super) fn advance(&self) -> Result<Self, Error> {
        let mut next = self.clone();
        next.record.revision = self.revision().checked_add(1).ok_or(Error::Exhausted)?;
        Ok(next)
    }

    pub(super) fn isolate(&mut self, failed: Launch, fault: Fault) -> Result<(), Error> {
        if self.quarantine().len() >= MAX_ISOLATED {
            return Err(Error::Exhausted);
        }
        self.record.isolated.push((failed, fault));
        self.record.active = None;
        self.record.rollback = None;
        self.record.phase = Phase::Recovery;
        if self.staged().is_some_and(|r| self.isolated(r)) {
            self.record.staged = None;
        }
        Ok(())
    }

    /// 原样持久化字节。禁止经浮点 JSON 解析重写修订、代次和序号。
    pub fn encode(&self) -> Result<Vec<u8>, Error> {
        let bytes = serde_json::to_vec(&self.record).map_err(|_| Error::InvalidRecord)?;
        if bytes.len() > MAX_RECORD {
            return Err(Error::Exhausted);
        }
        Ok(bytes)
    }

    /// 只接受宿主已经核实来源、连续性和最新修订的原件，不能从候选或缓存初始化。
    pub fn restore(scope: Scope, revision: u64, bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() > MAX_RECORD || revision == 0 {
            return Err(Error::InvalidRecord);
        }
        let state = Self {
            record: serde_json::from_slice(bytes).map_err(|_| Error::InvalidRecord)?,
        };
        if state.scope() != scope
            || state.revision() != revision
            || !state.valid()
            || state.encode()? != bytes
        {
            return Err(Error::InvalidRecord);
        }
        Ok(state)
    }

    fn valid(&self) -> bool {
        if self.record.format != FORMAT
            || self.quarantine().len() > MAX_ISOLATED
            || self.record.images.len() > 4
            || self.record.images.iter().enumerate().any(|(i, (r, pin))| {
                !self.retained().any(|held| held == *r)
                    || self.record.images[..i]
                        .iter()
                        .any(|(previous, p)| previous == r || p.approval == pin.approval)
            })
            || self
                .staged()
                .is_some_and(|r| r != self.highest() || self.isolated(r))
        {
            return false;
        }
        // 所有保留和隔离的版本都须满足同一序号只对应一份清单。
        let mut versions = std::collections::BTreeMap::new();
        let releases = self
            .retained()
            .chain([self.highest()])
            .chain(self.quarantine().iter().map(|(failed, _)| failed.release));
        for release in releases {
            if release.serial < self.embedded().serial
                || release.serial > self.highest().serial
                || versions
                    .insert(release.serial, release.manifest_sha256)
                    .is_some_and(|old| old != release.manifest_sha256)
            {
                return false;
            }
        }
        let mut previous = 0;
        let mut seen = std::collections::BTreeSet::new();
        let mut windows = std::collections::BTreeSet::new();
        for &(failed, _) in self.quarantine() {
            if failed.scope != self.scope()
                || failed.generation.get() >= self.revision()
                || failed.generation.get() <= previous
                || !windows.insert(failed.window)
                || !seen.insert(failed.release.manifest_sha256)
            {
                return false;
            }
            previous = failed.generation.get()
        }
        let Some(active) = self.active() else {
            return self.phase() == Phase::Recovery && self.rollback().is_none() && previous > 0;
        };
        // 至少一次启动和三次健康确认，之后才可能开始同版重开。
        if matches!(self.phase(), Phase::Restarting(_)) && active.generation.get() < 5 {
            return false;
        }
        let steps = match self.phase() {
            Phase::Waiting(signal) | Phase::Restarting(signal) => match signal {
                Signal::RootMounted => 0,
                Signal::FirstFrame => 1,
                Signal::AfterFrame => 2,
            },
            Phase::Healthy => 3,
            Phase::Recovery => return false,
        };
        active.scope == self.scope()
            && !windows.contains(&active.window)
            && active.generation.get() <= self.revision()
            && self.revision() - active.generation.get() >= steps
            && !self.isolated(active.release)
            && active.generation.get() > previous
            && self.staged() != Some(active.release)
            && self.rollback().is_none_or(|r| {
                r.serial < active.release.serial
                    && r.manifest_sha256 != active.release.manifest_sha256
                    && !self.isolated(r)
            })
    }
}
