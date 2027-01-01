//! 单窗、单展示期的状态页。宿主为每次展示独占登记一个实例，挂载号严格递增。
//! 仅执行本页已核的点击赋常量。关窗或展示结束先 close，再释放控件和排空原件。
use super::{Admitted, Failure, Installation, Label, State, View};
use crate::{diff, handoff, layout};
use std::cell::{Cell, RefCell};
use std::num::NonZeroU64;

mod core;
mod frame;
pub(crate) use core::Core;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Binding {
    pub target: handoff::Target,
    pub installation: NonZeroU64,
    pub display: u64,
    pub page: u32,
    pub mount: u64,
    pub environment: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stamp {
    pub binding: Binding,
    pub revision: u64,
}

/// 从已确认的实际按钮登记取原帧和引用。message.source 是动作引用，不能填赋值点。
#[derive(Clone, Copy)]
pub struct Click {
    pub stamp: Stamp,
    pub message: handoff::Message,
    pub button: u32,
    /// 原窗有序交接的序号，重建不归零。使用 handoff 时仅接纳成功结算的原件。
    pub sequence: u64,
}

#[derive(Clone, Copy)]
pub struct Scene<'a> {
    pub stamp: Stamp,
    pub state: &'a State<Label<'a>>,
    pub text: &'a Label<'a>,
    /// 仅本次受理的点击带原序号，全量重建不得再次提交该事件。
    pub sequence: Option<u64>,
}

pub struct Measurement {
    /// 本次可用逻辑宽高。正文、按钮按此宽度测量并纵排。
    pub size: [f64; 2],
    pub gap: f64,
    pub text: layout::Leaf,
    pub button: layout::Leaf,
}

/// 同一 UI 线程同步调用。current 逐次核原窗、展示、挂载、环境和当前资格。
/// apply 静默应用整批，成功须返回实际安装的帧号。调用方仅在 Rust 返回成功后
/// 开放交互。失败或失联停止交付，按最后一次已确认的状态重建。
/// 变更展示或安装需关闭原实例。测量环境改变时以新挂载重新测量。
pub trait Presenter {
    fn current(&self, binding: Binding) -> Option<Installation<'_>>;
    fn measure(&self, scene: Scene<'_>) -> Option<Measurement>;
    fn apply(
        &self,
        scene: Scene<'_>,
        frames: &[layout::Frame; 2],
        patch: diff::Patch<'_>,
    ) -> Option<Stamp>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Closed,
    Stale,
    Busy,
    Plan(Failure),
    NotState,
    Measure,
    Diff(diff::Error),
}

pub struct Instance<'a> {
    plan: &'a Admitted<'a>,
    host: &'a dyn Presenter,
    local: RefCell<Core>,
    closed: Cell<bool>,
}

impl<'a> Instance<'a> {
    pub fn mount(
        plan: &'a Admitted<'a>,
        binding: Binding,
        host: &'a dyn Presenter,
    ) -> Result<Self, Error> {
        let instance = Self {
            plan,
            host,
            local: RefCell::new(Core::new(binding)?),
            closed: Cell::new(false),
        };
        instance.render(&mut instance.local.borrow_mut(), binding, None)?;
        Ok(instance)
    }

    pub fn close(&self) {
        self.closed.set(true);
    }

    /// 只接受当前基线上的点击。受理后即消耗序号，即使测量或整批交付失败。
    pub fn click(&self, click: Click) -> Result<Stamp, Error> {
        let mut local = self.local.try_borrow_mut().map_err(|_| Error::Busy)?;
        if self.closed.get() {
            return Err(Error::Closed);
        }
        let b = local.stamp.binding;
        self.render(&mut local, b, Some(click))
    }

    /// 重新挂载全树。不得把失败批次的值或事件带入新挂载。
    pub fn rebuild(&self, mount: u64, environment: u64) -> Result<Stamp, Error> {
        let mut local = self.local.try_borrow_mut().map_err(|_| Error::Busy)?;
        if self.closed.get() {
            return Err(Error::Closed);
        }
        if mount <= local.stamp.binding.mount || environment == 0 {
            return Err(Error::Stale);
        }
        let b = Binding {
            mount,
            environment,
            ..local.stamp.binding
        };
        // 已取得独占借用。同步测量或应用若因异常中断，允许从新挂载重建。
        local.discard();
        self.render(&mut local, b, None)
    }

    fn view(&self, b: Binding) -> Result<State<Label<'_>>, Error> {
        if self.closed.get() {
            return Err(Error::Closed);
        }
        let current = self.host.current(b);
        if self.closed.get() {
            return Err(Error::Closed);
        }
        let current = current
            .filter(|i| i.generation == b.installation)
            .ok_or(Error::Stale)?;
        match self.plan.open(&current, b.page).map_err(Error::Plan)? {
            View::State(s) => Ok(s),
            _ => Err(Error::NotState),
        }
    }

    fn render(
        &self,
        local: &mut Core,
        binding: Binding,
        click: Option<Click>,
    ) -> Result<Stamp, Error> {
        let s = self.view(binding).inspect_err(|_| local.discard())?;
        local.begin(binding, &s, click)?;
        let measured = self.host.measure(local.scene(&s)?).ok_or_else(|| {
            local.discard();
            Error::Measure
        })?;
        self.view(binding).inspect_err(|_| local.discard())?;
        let ack = local.propose(&s, measured, |scene, geometry, patch| {
            self.host.apply(scene, geometry, patch)
        })?;
        local.finish(ack.filter(|_| self.view(binding).is_ok()))
    }
}
