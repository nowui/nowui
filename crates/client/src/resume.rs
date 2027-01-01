//! 每个窗口独占一条恢复队列。宿主先登记，再调用 SDK；生产线程只能回投原票和结果。
//! 宿主在后续事件轮调用 next，一次至多交付一个动作段。已发命令沿原回执另核。
use std::{collections::VecDeque, marker::PhantomData, rc::Rc, sync::Arc};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Origin {
    pub instance: u64,
    pub display: u64,
    pub owner: u64,
    pub mount: u64,
    pub revision: u64,
    pub action: u32,
    pub slot: Option<u32>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Check {
    Start,
    Wait,
    Resume,
    Publish,
}
/// 非阻塞查询原窗口的当前资格。Start 核来源挂载，后续核原展示期和逻辑所有者。
pub type Authority<'a> = dyn Fn(Origin, Check) -> bool + 'a;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Closed,
    Invalid,
    Stale,
    Limit,
}
/// id 是本窗口不可复用的动作实例，sequence 是该动作的独立等待序号。
#[derive(Clone, Debug)]
pub struct Ticket {
    window: Arc<()>,
    id: u64,
    sequence: u32,
}
impl Ticket {
    pub fn id(&self) -> u64 {
        self.id
    }
    pub fn sequence(&self) -> u32 {
        self.sequence
    }
}

enum Stage {
    Waiting,
    Ready(Vec<u8>),
    Running,
    Cancelled { pending: bool },
    Draining,
}
struct Job {
    origin: Origin,
    ticket: Ticket,
    stage: Stage,
    registered: u64,
}
pub struct Window {
    identity: Arc<()>,
    serial: u64,
    closed: bool,
    jobs: Vec<Job>,
    ready: VecDeque<(u64, u64)>,
    slots: usize,
    bytes: usize,
    // 只有票可以跨线程，恢复必须留在创建窗口的线程。
    local: PhantomData<Rc<()>>,
}
pub struct Segment<'a> {
    window: &'a mut Window,
    current: &'a Authority<'a>,
    entered: u64,
}
#[derive(Debug, PartialEq, Eq)]
#[must_use = "宿主须处理结束和取消的清理"]
pub enum Outcome {
    Idle,
    Waiting(u64),
    /// 宿主只在以下两个终态清理动作一次。取消并不等于底层调用已结束。
    Finished(u64),
    Cancelled(u64),
}

impl Window {
    /// 每个槽最多保留 bytes 字节，包括 Vec 的空闲容量。
    pub fn new(slots: usize, bytes: usize) -> Result<Self, Error> {
        if !(1..=256).contains(&slots) || bytes > 65536 || slots * bytes > 1024 * 1024 {
            return Err(Error::Limit);
        }
        Ok(Self {
            identity: Arc::new(()),
            serial: 0,
            closed: false,
            jobs: Vec::new(),
            ready: VecDeque::new(),
            slots,
            bytes,
            local: PhantomData,
        })
    }
    /// 包含取消后仍在等待底层归还的槽位。Idle 不能代替此计数。
    pub fn outstanding(&self) -> usize {
        self.jobs.len()
    }
    pub fn turn<R>(&mut self, current: &Authority<'_>, f: impl FnOnce(&mut Segment<'_>) -> R) -> R {
        f(&mut Segment {
            entered: self.serial,
            window: self,
            current,
        })
    }
    fn find(&self, t: &Ticket) -> Option<usize> {
        if !Arc::ptr_eq(&self.identity, &t.window) {
            return None;
        }
        self.jobs
            .iter()
            .position(|j| j.ticket.id == t.id && j.ticket.sequence == t.sequence)
    }
    fn cancel_at(&mut self, i: usize) {
        let job = &mut self.jobs[i];
        match job.stage {
            Stage::Waiting => self.ready.push_back((job.registered, job.ticket.id)),
            Stage::Ready(_) | Stage::Running => {}
            Stage::Cancelled { .. } | Stage::Draining => return,
        }
        job.stage = Stage::Cancelled {
            pending: matches!(job.stage, Stage::Waiting),
        };
    }
    /// 展示离开或撤权时主动唤醒需要清理的等待方。已结束动作不能恢复。
    pub fn invalidate(&mut self, invalid: impl Fn(Origin) -> bool) {
        for i in 0..self.jobs.len() {
            if invalid(self.jobs[i].origin) {
                self.cancel_at(i)
            }
        }
    }
    pub fn close(&mut self) {
        self.closed = true;
        self.invalidate(|_| true)
    }
    /// 同步段结束后由原窗口调用。恢复回调接管本次结果，提交前须走 publish。
    pub fn next(
        &mut self,
        current: &Authority<'_>,
        resume: impl FnOnce(&mut Segment<'_>, &Ticket, Vec<u8>),
    ) -> Outcome {
        let Some((_, id)) = self.ready.pop_front() else {
            return Outcome::Idle;
        };
        let i = self
            .jobs
            .iter()
            .position(|j| j.ticket.id == id)
            .expect("queued job");
        if matches!(self.jobs[i].stage, Stage::Ready(_))
            && !current(self.jobs[i].origin, Check::Resume)
        {
            self.cancel_at(i)
        }
        if matches!(self.jobs[i].stage, Stage::Ready(_)) {
            let job = &mut self.jobs[i];
            let Stage::Ready(bytes) = std::mem::replace(&mut job.stage, Stage::Running) else {
                unreachable!()
            };
            let t = job.ticket.clone();
            self.turn(current, |s| resume(s, &t, bytes));
        }
        // 回调可能归还其他等待或同步替换当前槽，不能沿用旧下标。
        let i = self
            .jobs
            .iter()
            .position(|j| j.ticket.id == id)
            .expect("active job");
        match self.jobs[i].stage {
            Stage::Running => {
                self.jobs.swap_remove(i);
                Outcome::Finished(id)
            }
            Stage::Cancelled { pending } => {
                self.ready.retain(|&(_, v)| v != id);
                if pending {
                    self.jobs[i].stage = Stage::Draining
                } else {
                    self.jobs.swap_remove(i);
                }
                Outcome::Cancelled(id)
            }
            Stage::Waiting | Stage::Ready(_) => Outcome::Waiting(id),
            Stage::Draining => unreachable!(),
        }
    }
}

impl Segment<'_> {
    /// 创建动作并登记首个等待。只有同一实例、展示期、所有者和刷新槽才互相替换。
    pub fn begin(&mut self, origin: Origin) -> Result<Ticket, Error> {
        let w = &mut self.window;
        if w.closed {
            return Err(Error::Closed);
        }
        if [
            origin.instance,
            origin.display,
            origin.owner,
            origin.mount,
            origin.revision,
        ]
        .contains(&0)
            || origin.action == 0
            || origin.slot == Some(0)
        {
            return Err(Error::Invalid);
        }
        if !(self.current)(origin, Check::Start) {
            return Err(Error::Stale);
        }
        if w.jobs.len() == w.slots {
            return Err(Error::Limit);
        }
        w.serial = w.serial.checked_add(1).ok_or(Error::Limit)?;
        if origin.slot.is_some() {
            w.invalidate(|o| {
                o.instance == origin.instance
                    && o.display == origin.display
                    && o.owner == origin.owner
                    && o.slot == origin.slot
            });
        }
        let ticket = Ticket {
            window: w.identity.clone(),
            id: w.serial,
            sequence: 1,
        };
        w.jobs.push(Job {
            origin,
            ticket: ticket.clone(),
            stage: Stage::Waiting,
            registered: w.serial,
        });
        Ok(ticket)
    }
    fn running(&mut self, t: &Ticket, check: Check) -> Result<usize, Error> {
        let i = self.window.find(t).ok_or(Error::Stale)?;
        let job = &self.window.jobs[i];
        if !matches!(job.stage, Stage::Running) {
            return Err(Error::Stale);
        }
        if !(self.current)(job.origin, check) {
            self.window.cancel_at(i);
            return Err(Error::Stale);
        }
        Ok(i)
    }
    pub fn wait(&mut self, prior: &Ticket) -> Result<Ticket, Error> {
        let i = self.running(prior, Check::Wait)?;
        let Some((sequence, serial)) = prior
            .sequence
            .checked_add(1)
            .zip(self.window.serial.checked_add(1))
        else {
            self.window.cancel_at(i);
            return Err(Error::Limit);
        };
        self.window.serial = serial;
        let job = &mut self.window.jobs[i];
        job.registered = self.window.serial;
        job.ticket.sequence = sequence;
        job.stage = Stage::Waiting;
        Ok(job.ticket.clone())
    }
    pub fn publish(&mut self, t: &Ticket, apply: impl FnOnce()) -> Result<(), Error> {
        self.running(t, Check::Publish)?;
        apply();
        Ok(())
    }
    /// 归还原调用。迟到、重复、超限结果交回宿主释放，不得再发布。
    pub fn settle(&mut self, t: &Ticket, bytes: Vec<u8>) -> Result<(), (Error, Vec<u8>)> {
        let w = &mut self.window;
        let Some(i) = w.find(t) else {
            return Err((Error::Stale, bytes));
        };
        let job = &mut w.jobs[i];
        match job.stage {
            Stage::Waiting => {
                // 仅在本同步段内登记且命中的等待按登记序插入。先前挂起的按实际到达顺序。
                let order = job.registered;
                let pos = if order > self.entered {
                    w.ready
                        .iter()
                        .position(|&(n, _)| n > order)
                        .unwrap_or(w.ready.len())
                } else {
                    w.ready.len()
                };
                w.ready.insert(pos, (order, t.id));
                if bytes.capacity() <= w.bytes {
                    job.stage = Stage::Ready(bytes);
                    return Ok(());
                }
                job.stage = Stage::Cancelled { pending: false };
                return Err((Error::Limit, bytes));
            }
            Stage::Cancelled { pending: true } => job.stage = Stage::Cancelled { pending: false },
            Stage::Draining => {
                w.jobs.swap_remove(i);
            }
            _ => {}
        }
        Err((Error::Stale, bytes))
    }
    /// 取消精确等待。要终止同一展示期的所有动作，用 Window::invalidate。
    pub fn cancel(&mut self, t: &Ticket) {
        if let Some(i) = self.window.find(t) {
            self.window.cancel_at(i)
        }
    }
    pub fn close(&mut self) {
        self.window.close()
    }
}
#[cfg(test)]
mod tests;
