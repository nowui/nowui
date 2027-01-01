//! 每窗一个待定位请求。Host 在 UI 线程按当前事实逐步执行，不排队重放返回的指令。
//! 用户滚动或转焦须立即撤销请求，异步回报只能持原票重新核对。
use std::rc::Rc;

mod vertical;
pub use vertical::{Move, Rect, Scroll, View};

/// display 区分页面再次展示，instance 区分同键重建，interaction 随用户接管递增。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Target {
    pub window: u64,
    pub display: u64,
    pub node: u64,
    pub instance: u64,
    pub interaction: u64,
}

/// 由宿主核实本窗当前权限、逻辑目标和控件事实。mount 是宿主实体的挂载代次。
#[derive(Clone, Copy)]
pub struct Observed {
    pub target: Target,
    pub allowed: bool,
    pub expanded: bool,
    pub mount: Option<u64>,
    pub focused: bool,
}

#[derive(Debug, PartialEq)]
pub enum Step {
    Expand,
    Mount,
    Focus,
    /// 上一步尚未确认，或已聚焦但尚无最终几何。
    Wait,
    /// 定位结束。空数组表示已完全可见。
    Place(Vec<Move>),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Stale,
    Invalid,
    Limit,
    Obstructed,
}

#[derive(Clone)]
pub struct Ticket(Rc<()>);

#[derive(Default)]
pub struct Window {
    pending: Option<Request>,
}

struct Request {
    ticket: Ticket,
    target: Target,
    stage: Stage,
}

enum Stage {
    Initial,
    Expanding,
    Mounting,
    Focusing(u64),
    Focused(u64),
}

impl Window {
    pub fn request(&mut self, target: Target) -> Ticket {
        let ticket = Ticket(Rc::new(()));
        self.pending = Some(Request {
            ticket: ticket.clone(),
            target,
            stage: Stage::Initial,
        });
        ticket
    }

    pub fn take_over(&mut self) {
        self.pending = None;
    }

    /// 同步读取并立即应用。view 只在已确认聚焦后提供，必须来自这次最终布局。
    /// 若平台只能延后执行，须在真正执行时再调用此入口。
    pub fn next(
        &mut self,
        ticket: &Ticket,
        now: Observed,
        view: Option<View<'_>>,
    ) -> Result<Step, Error> {
        let Some(req) = self
            .pending
            .as_mut()
            .filter(|r| Rc::ptr_eq(&r.ticket.0, &ticket.0))
        else {
            return Err(Error::Stale);
        };
        let result = req.advance(now, view);
        if matches!(result, Ok(Step::Place(_)) | Err(_)) {
            self.pending = None;
        }
        result
    }
}

impl Request {
    fn advance(&mut self, now: Observed, view: Option<View<'_>>) -> Result<Step, Error> {
        if now.target != self.target || !now.allowed {
            return Err(Error::Stale);
        }
        if now.mount == Some(0) || (now.focused && (!now.expanded || now.mount.is_none())) {
            return Err(Error::Invalid);
        }
        if !now.expanded {
            return match self.stage {
                Stage::Initial => {
                    self.stage = Stage::Expanding;
                    Ok(Step::Expand)
                }
                Stage::Expanding => Ok(Step::Wait),
                _ => Err(Error::Stale),
            };
        }
        let Some(mount) = now.mount else {
            return match self.stage {
                Stage::Initial | Stage::Expanding => {
                    self.stage = Stage::Mounting;
                    Ok(Step::Mount)
                }
                Stage::Mounting => Ok(Step::Wait),
                _ => Err(Error::Stale),
            };
        };
        match self.stage {
            Stage::Focusing(old) | Stage::Focused(old) if old != mount => return Err(Error::Stale),
            Stage::Focused(_) if !now.focused => return Err(Error::Stale),
            Stage::Focusing(_) if !now.focused => return Ok(Step::Wait),
            _ if !now.focused => {
                self.stage = Stage::Focusing(mount);
                return Ok(Step::Focus);
            }
            _ => self.stage = Stage::Focused(mount),
        }
        match view {
            Some(v) => v.place().map(Step::Place),
            None => Ok(Step::Wait),
        }
    }
}

#[cfg(test)]
mod tests;
