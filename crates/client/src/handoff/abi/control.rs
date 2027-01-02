//! Apple 受控输入只在本编译目标、原窗原挂载中接收已确认帧的事件。
use super::{Producer, SeqCst, Status, Target, Window, owner, required};
use crate::{diff, native};

#[cfg(target_os = "macos")]
pub(super) const TARGET: native::Target = native::Target::MacOs;
#[cfg(target_os = "ios")]
pub(super) const TARGET: native::Target = native::Target::Ios;

pub(super) unsafe fn context<'a, F: Copy>(
    p: *const Producer,
    f: *const F,
    size: u32,
    identity: fn(&F) -> (Target, u64, u64),
) -> Result<(&'a Window, F), Status> {
    if size != size_of::<F>() as u32 {
        return Err(Status::Size);
    }
    let window = unsafe { owner(p)? };
    required(f.cast_mut())?;
    let frame = unsafe { f.read() };
    let (target, display, mount) = identity(&frame);
    if window.config.target != target || display == 0 || mount == 0 {
        return Err(Status::Stale);
    }
    if window.queue.closed.load(SeqCst) {
        return Err(Status::Closed);
    }
    Ok((window, frame))
}

pub(super) enum Phase {
    Pending(diff::Pending),
    Ready { after: u64 },
    Closed,
}

impl Phase {
    pub(super) fn after(&self) -> Result<u64, Status> {
        match self {
            Self::Ready { after } => Ok(*after),
            Self::Pending(_) => Err(Status::Busy),
            Self::Closed => Err(Status::Closed),
        }
    }

    pub(super) fn finish(
        &mut self,
        window: &Window,
        tree: &diff::Window,
        applied: u32,
    ) -> Result<(), Status> {
        if applied > 1 {
            return Err(Status::Argument);
        }
        let previous = std::mem::replace(self, Self::Closed);
        let Self::Pending(pending) = previous else {
            *self = previous;
            return Err(Status::Stale);
        };
        if applied == 1 {
            tree.confirm(pending).map_err(|_| Status::Stale)?;
            // 包括同值回填。此前已入队的动作不能在新帧下重新取票。
            *self = Self::Ready {
                after: window.sequence.get(),
            };
        }
        Ok(())
    }
}
