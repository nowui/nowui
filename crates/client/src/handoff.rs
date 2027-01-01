//! 每窗一个分配线程、一个消费者。队列和在途项共同占用预算。
//! 分配线程保留所有原件。消费者只借不可变字节，不持有平台对象或释放函数。
//! 归还状态跟随原件，不需要向可能已经关闭的业务队列另投确认。
mod abi;
use std::{
    cell::Cell,
    marker::PhantomData,
    rc::Rc,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicU8, Ordering::SeqCst},
    },
};

pub const VERSION: u32 = 1;
pub const MAX_BYTES: u32 = 1024 * 1024;

/// 原件在当前线程分配，提交前不能转移线程。入队失败仍由调用者持有。
pub struct Buffer {
    bytes: Box<[u8]>,
    local: PhantomData<Rc<()>>,
}

impl Buffer {
    pub fn copy(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() > MAX_BYTES as usize {
            return Err(Error::Limit);
        }
        Ok(Self {
            bytes: bytes.into(),
            local: PhantomData,
        })
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }
}

impl std::fmt::Debug for Buffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Buffer")
            .field("len", &self.bytes.len())
            .finish_non_exhaustive()
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Target {
    pub window: u64,
    pub generation: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Config {
    pub version: u32,
    pub size: u32,
    pub target: Target,
    pub slots: u32,
    pub bytes: u32,
}

/// 不透明二进制，长度取原字节切片。motion 为零时逐项交接，非零为连续位移流号。
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Message {
    pub target: Target,
    pub source: u64,
    pub mount: u64,
    pub motion: u64,
    pub micros: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Version,
    Size,
    Limit,
    Stale,
    Busy,
    Closed,
}

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    Used,
    Discarded,
    Cancelled,
    Replaced,
    Closed,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Returned {
    pub target: Target,
    pub sequence: u64,
    pub end: End,
}

#[derive(Debug)]
pub struct Ticket {
    owner: Rc<()>,
    sequence: u64,
}
impl Ticket {
    pub fn sequence(&self) -> u64 {
        self.sequence
    }
}

#[derive(Debug)]
pub struct Posted {
    pub ticket: Ticket,
    /// 相邻同流替换时旧原件已经在本线程释放。
    pub replaced: Option<Returned>,
}

const READY: u8 = 0;
const TAKEN: u8 = 1;
const USED: u8 = 2;
const DISCARDED: u8 = 3;
const CANCELLED: u8 = 4;

struct Entry {
    sequence: u64,
    message: Message,
    bytes: Box<[u8]>,
    state: AtomicU8,
}

impl Entry {
    fn returned(&self, end: End) -> Returned {
        Returned {
            target: self.message.target,
            sequence: self.sequence,
            end,
        }
    }
    fn replaces(&self, next: Message) -> bool {
        next.motion != 0
            && self.message.motion == next.motion
            && self.message.source == next.source
            && self.message.mount == next.mount
            && self.state.load(SeqCst) == READY
    }
}

struct Queue {
    closed: AtomicBool,
    entries: Mutex<Vec<Arc<Entry>>>,
}
impl Queue {
    fn poll(&self) -> Result<MutexGuard<'_, Vec<Arc<Entry>>>, Error> {
        self.entries.try_lock().map_err(|_| Error::Busy)
    }
}

pub struct Window {
    owner: Rc<()>,
    config: Config,
    sequence: Cell<u64>,
    attached: Cell<bool>,
    queue: Queue,
}

impl Window {
    pub fn new(config: Config) -> Result<Self, Error> {
        if config.version != VERSION {
            return Err(Error::Version);
        }
        if config.size != size_of::<Config>() as u32 {
            return Err(Error::Size);
        }
        if config.target.window == 0 || config.target.generation == 0 {
            return Err(Error::Stale);
        }
        if !(1..=256).contains(&config.slots) || !(1..=MAX_BYTES).contains(&config.bytes) {
            return Err(Error::Limit);
        }
        Ok(Self {
            owner: Rc::new(()),
            config,
            sequence: Cell::new(0),
            attached: Cell::new(false),
            queue: Queue {
                closed: AtomicBool::new(false),
                entries: Mutex::new(Vec::with_capacity(config.slots as usize)),
            },
        })
    }

    /// 只交出一个接收端，其借用期不能超过本窗。关窗后保留分配端直至归还核齐。
    pub fn receiver(&self) -> Result<Receiver<'_>, Error> {
        if self.queue.closed.load(SeqCst) {
            return Err(Error::Closed);
        }
        if self.attached.replace(true) {
            return Err(Error::Busy);
        }
        Ok(Receiver { queue: &self.queue })
    }

    /// 任一拒绝均把未接收的同一份分配退回生产方。
    pub fn post(&self, message: Message, buffer: Buffer) -> Result<Posted, (Error, Buffer)> {
        if self.queue.closed.load(SeqCst) {
            return Err((Error::Closed, buffer));
        }
        if self.config.target != message.target || message.source == 0 || message.mount == 0 {
            return Err((Error::Stale, buffer));
        }
        let Some(sequence) = self.sequence.get().checked_add(1) else {
            return Err((Error::Limit, buffer));
        };
        let Ok(mut q) = self.queue.poll() else {
            return Err((Error::Busy, buffer));
        };
        let keep = q.len()
            - usize::from(
                q.last()
                    .is_some_and(|e| e.sequence == self.sequence.get() && e.replaces(message)),
            );
        let occupied = q[..keep].iter().map(|e| e.bytes.len()).sum::<usize>();
        if keep == self.config.slots as usize
            || buffer.bytes.len() > self.config.bytes as usize - occupied
        {
            return Err((Error::Limit, buffer));
        }
        let replaced = if keep < q.len() {
            q.pop().map(|e| e.returned(End::Replaced))
        } else {
            None
        };
        q.push(Arc::new(Entry {
            sequence,
            message,
            bytes: buffer.bytes,
            state: AtomicU8::new(READY),
        }));
        self.sequence.set(sequence);
        Ok(Posted {
            ticket: Ticket {
                owner: self.owner.clone(),
                sequence,
            },
            replaced,
        })
    }

    pub fn cancel(&self, ticket: &Ticket) -> Result<(), Error> {
        if !Rc::ptr_eq(&ticket.owner, &self.owner) {
            return Err(Error::Stale);
        }
        if self.queue.closed.load(SeqCst) {
            return Err(Error::Closed);
        }
        let q = self.queue.poll()?;
        let entry = q
            .iter()
            .find(|e| e.sequence == ticket.sequence)
            .ok_or(Error::Stale)?;
        entry
            .state
            .try_update(SeqCst, SeqCst, |v| {
                matches!(v, READY | TAKEN).then_some(CANCELLED)
            })
            .map(|_| ())
            .map_err(|_| Error::Stale)
    }

    pub fn close(&self) {
        self.queue.closed.store(true, SeqCst);
    }

    /// 返回本次逐件释放依据和仍占用的份数。即便已取消也须等消费者结束借用。
    pub fn reclaim(&self) -> Result<(Vec<Returned>, usize), Error> {
        let mut q = self.queue.poll()?;
        let closed = self.queue.closed.load(SeqCst);
        let mut released = Vec::new();
        q.retain(|e| {
            // 借出只在同一个队列锁内发生，消费者没有复制入口。
            if Arc::strong_count(e) != 1 {
                return true;
            }
            let end = match e.state.load(SeqCst) {
                USED => End::Used,
                DISCARDED => End::Discarded,
                CANCELLED => End::Cancelled,
                _ if closed => End::Closed,
                _ => return true,
            };
            released.push(e.returned(end));
            false
        });
        Ok((released, q.len()))
    }
}

pub struct Receiver<'a> {
    queue: &'a Queue,
}
impl Receiver<'_> {
    pub fn try_next(&mut self) -> Result<Option<Delivery<'_>>, Error> {
        let q = self.queue.poll()?;
        if self.queue.closed.load(SeqCst) {
            return Err(Error::Closed);
        }
        let Some(entry) = q.iter().find(|e| e.state.load(SeqCst) == READY) else {
            return Ok(None);
        };
        entry.state.store(TAKEN, SeqCst);
        Ok(Some(Delivery {
            entry: entry.clone(),
            closed: &self.queue.closed,
            local: PhantomData,
        }))
    }
}

impl Drop for Receiver<'_> {
    fn drop(&mut self) {
        self.queue.closed.store(true, SeqCst);
    }
}

/// 独占这一份使用权。借用已开始时取消仅阻止后续采用，不能提前释放原件。
pub struct Delivery<'a> {
    entry: Arc<Entry>,
    closed: &'a AtomicBool,
    local: PhantomData<Rc<()>>,
}
impl Delivery<'_> {
    pub fn sequence(&self) -> u64 {
        self.entry.sequence
    }
    pub fn read(&self) -> Option<(Message, &[u8])> {
        (!self.closed.load(SeqCst) && self.entry.state.load(SeqCst) == TAKEN)
            .then_some((self.entry.message, &self.entry.bytes))
    }
    /// 只有成功结算才可采用本次结果。Host 发布前仍须复核当前挂载与窗口代次。
    pub fn finish(self) -> bool {
        if self
            .entry
            .state
            .compare_exchange(TAKEN, USED, SeqCst, SeqCst)
            .is_err()
        {
            return false;
        }
        if self.closed.load(SeqCst) {
            // 本份仍在借用，分配方此刻不能回收。
            self.entry.state.store(TAKEN, SeqCst);
            return false;
        }
        true
    }
}
impl Drop for Delivery<'_> {
    fn drop(&mut self) {
        if !self.closed.load(SeqCst) {
            let _ = self
                .entry
                .state
                .compare_exchange(TAKEN, DISCARDED, SeqCst, SeqCst);
        }
    }
}

#[cfg(test)]
mod tests;
