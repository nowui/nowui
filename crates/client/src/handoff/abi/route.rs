//! 仅受检两页的原窗等待。AppKit 独立核实激活、条目和退栈。这里只认同一次实际收发。
use super::{End, Message, Producer, Returned, Status, Target, boundary, control, required};
use crate::resume::{self, Check, Origin, Outcome, Ticket};

const BEGIN: u32 = 1;
const SHOW: u32 = 2;
const FINISH: u32 = 3;
const SETTLE: u32 = 4;
const TAKE: u32 = 5;
const DROP: u32 = 6;

const FAILED: u32 = 1;
const CANCELLED: u32 = 2;
const CONFIRMED: u32 = 3;

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
struct Frame {
    target: Target,
    source: u64,
    display: u64,
    mount: u64,
    revision: u64,
    action: u64,
    entry: u64,
    shown: u64,
    finish: u64,
    returned: u64,
    navigation: u32,
    destination: u32,
    finish_route: u32,
}

impl Frame {
    fn origin(self) -> Origin {
        Origin {
            instance: self.source,
            display: self.display,
            owner: self.action,
            mount: self.mount,
            revision: self.revision,
            action: self.navigation,
            slot: None,
        }
    }
}

struct Click {
    sequence: u64,
    source: u64,
    mount: u64,
    used: bool,
}

struct Wait {
    frame: Frame,
    ticket: Ticket,
    ready: bool,
}

pub(super) struct Slot {
    click: Option<Click>,
    queue: resume::Window,
    wait: Option<Wait>,
}

impl Slot {
    pub(super) fn new() -> Result<Self, Status> {
        // 同窗独占一个打开动作。队列不复制证明或正文，返回值只取原页。
        Ok(Self {
            click: None,
            queue: resume::Window::new(1, 0).map_err(|_| Status::Limit)?,
            wait: None,
        })
    }

    pub(super) fn posted(&mut self, sequence: u64, msg: Message, length: u32) {
        self.click = (msg.motion == 0 && length == 0).then_some(Click {
            sequence,
            source: msg.source,
            mount: msg.mount,
            used: false,
        });
    }

    pub(super) fn reclaimed(&mut self, items: &[Returned]) {
        if let Some(c) = &mut self.click {
            c.used |= items
                .iter()
                .any(|r| r.sequence == c.sequence && r.end == End::Used);
        }
    }

    fn used(click: Option<&Click>, sequence: u64, source: u32, mount: u64) -> bool {
        click.is_some_and(|c| {
            c.used && (c.sequence, c.source, c.mount) == (sequence, u64::from(source), mount)
        })
    }

    pub(super) fn stop(&mut self) {
        self.click = None;
        if let Some(wait) = self.wait.take() {
            let q = &mut self.queue;
            // 这里没有另一个异步持有方。未退栈的登记由本窗一并归还。
            q.turn(&|_, _| false, |s| {
                if !wait.ready {
                    let settled = s.settle(&wait.ticket, Vec::new());
                    debug_assert!(settled.is_ok());
                }
                s.cancel(&wait.ticket);
            });
            let result = q.next(&|_, _| false, |_, _, _| {});
            debug_assert_eq!(result, Outcome::Cancelled(wait.ticket.id()));
        }
    }

    fn begin(&mut self, f: Frame) -> Result<u32, Status> {
        if self.wait.is_some() {
            return Err(Status::Busy);
        }
        if !Self::used(self.click.as_ref(), f.action, f.navigation, f.mount)
            || f.source == 0
            || f.revision == 0
            || f.destination == 0
            || f.finish_route == 0
            || f.finish_route == f.navigation
            || [f.entry, f.shown, f.finish, f.returned] != [0; 4]
        {
            return Err(Status::Stale);
        }
        let ticket = self
            .queue
            .turn(&|o, check| check == Check::Start && o == f.origin(), |s| {
                s.begin(f.origin())
            })
            .map_err(|e| {
                if e == resume::Error::Limit {
                    Status::Limit
                } else {
                    Status::Stale
                }
            })?;
        self.click = None;
        self.wait = Some(Wait {
            frame: f,
            ticket,
            ready: false,
        });
        Ok(0)
    }

    fn take(&mut self, f: Frame) -> Result<u32, Status> {
        // 先消费唯一登记。原展示代只标识发起点，实际返回须匹配新展示代。
        let wait = self.wait.take().ok_or(Status::Stale)?;
        let current = |o, check| o == f.origin() && matches!(check, Check::Resume | Check::Publish);
        let mut decision = 0;
        let result = self.queue.next(&current, |s, t, _| {
            if t.id() != wait.ticket.id() || t.sequence() != wait.ticket.sequence() {
                return;
            }
            if f.entry == 0 {
                decision = FAILED;
            } else if f.finish == 0 {
                decision = CANCELLED;
            } else if s.publish(t, || decision = CONFIRMED).is_err() {
                decision = 0;
            }
        });
        if decision == 0 || result != Outcome::Finished(wait.ticket.id()) {
            return Err(Status::Stale);
        }
        Ok(decision)
    }

    fn step(&mut self, f: Frame, step: u32) -> Result<u32, Status> {
        if step == BEGIN {
            return self.begin(f);
        }
        let wait = self.wait.as_mut().ok_or(Status::Stale)?;
        let old = wait.frame;
        match step {
            DROP if f == old => self.stop(),
            SHOW if !wait.ready
                && old.entry == 0
                && f.entry != 0
                && f.entry != f.source
                && f.shown > f.display
                && f == (Frame {
                    entry: f.entry,
                    shown: f.shown,
                    ..old
                }) =>
            {
                // 目标挂载前的消息不能当作本次确认。
                self.click = None;
                wait.frame = f;
            }
            FINISH
                if !wait.ready
                    && old.entry != 0
                    && old.finish == 0
                    && f.finish > f.action
                    && Self::used(self.click.as_ref(), f.finish, f.finish_route, f.mount)
                    && f == (Frame {
                        finish: f.finish,
                        ..old
                    }) =>
            {
                self.click = None;
                wait.frame = f;
            }
            SETTLE
                if !wait.ready
                    && f == (Frame {
                        returned: f.returned,
                        ..old
                    })
                    && (f.entry == 0 && f.returned == 0
                        || f.entry != 0 && f.returned > f.shown) =>
            {
                self.queue
                    .turn(&|_, _| false, |s| s.settle(&wait.ticket, Vec::new()))
                    .map_err(|_| Status::Stale)?;
                wait.ready = true;
                wait.frame = f;
            }
            TAKE if wait.ready && f == old => return self.take(f),
            _ => return Err(Status::Stale),
        }
        Ok(0)
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_route_step(
    p: *const Producer,
    frame: *const Frame,
    size: u32,
    step: u32,
    outcome: *mut u32,
) -> u32 {
    boundary(|| {
        required(outcome)?;
        let (_, f) =
            unsafe { control::context(p, frame, size, |f| (f.target, f.display, f.mount))? };
        let result = unsafe { &*p }.route.borrow_mut().step(f, step)?;
        unsafe { outcome.write(result) };
        Ok(())
    })
}
