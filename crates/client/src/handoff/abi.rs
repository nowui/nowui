//! 对应 include/nowui_client.h。所有外来指针的存活、独占与线程约定见该头文件。
//! 两端各有唯一所有者。生产端在堆上固定到消费端结束，队列借用不跨过销毁。
use super::*;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod choice;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod control;
#[cfg(target_os = "macos")]
mod dialog;
mod editor;
#[cfg(target_os = "macos")]
mod form;
mod image;
#[cfg(target_os = "macos")]
mod launch;
mod list;
#[cfg(target_os = "macos")]
mod navigation;
#[cfg(any(target_os = "android", test))]
mod number;
#[cfg(target_os = "macos")]
mod picker;
#[cfg(target_os = "macos")]
mod route;
mod state;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod switch;
#[cfg(target_os = "macos")]
mod table;
mod texts;
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    ptr,
    thread::{ThreadId, current},
};

struct Producer {
    thread: ThreadId,
    window: Window,
    detached: Arc<AtomicBool>,
    #[cfg(target_os = "macos")]
    route: std::cell::RefCell<route::Slot>,
}

struct Consumer<'a> {
    thread: Option<ThreadId>,
    receiver: Receiver<'a>,
    capacity: u32,
    detached: Arc<AtomicBool>,
}

#[repr(u32)]
enum Status {
    Ok,
    Version,
    Size,
    Limit,
    Stale,
    Busy,
    Closed,
    Empty,
    Argument,
    Thread,
    Encoding,
    Offset,
    Internal,
    Unverified,
}

impl From<Error> for Status {
    fn from(error: Error) -> Self {
        match error {
            Error::Version => Self::Version,
            Error::Size => Self::Size,
            Error::Limit => Self::Limit,
            Error::Stale => Self::Stale,
            Error::Busy => Self::Busy,
            Error::Closed => Self::Closed,
        }
    }
}

fn boundary(call: impl FnOnce() -> Result<(), Status>) -> u32 {
    (match catch_unwind(AssertUnwindSafe(call)) {
        Ok(Ok(())) => Status::Ok,
        Ok(Err(error)) => error,
        Err(_) => Status::Internal,
    }) as u32
}

fn required<T>(output: *mut T) -> Result<(), Status> {
    if output.is_null() || !output.is_aligned() {
        return Err(Status::Argument);
    }
    Ok(())
}

unsafe fn input<'a>(data: *const u8, length: u32) -> Result<&'a [u8], Status> {
    if length > MAX_BYTES {
        return Err(Status::Limit);
    }
    if length == 0 {
        return Ok(&[]);
    }
    required(data.cast_mut())?;
    // 调用方保留连续可读区间到本次返回，长度已受限。
    Ok(unsafe { std::slice::from_raw_parts(data, length as usize) })
}

// 解码器借用原页。跨边界只交相对位置，包含空串的零长度区间。
fn page_offset(page: &[u8], value: &str) -> Result<u32, Status> {
    value
        .as_ptr()
        .addr()
        .checked_sub(page.as_ptr().addr())
        .filter(|&i| i <= page.len() && value.len() <= page.len() - i)
        .map(|i| i as u32)
        .ok_or(Status::Unverified)
}

unsafe fn owner<'a>(producer: *const Producer) -> Result<&'a Window, Status> {
    required(producer.cast_mut())?;
    let p = unsafe { &*producer };
    if p.thread != current().id() {
        return Err(Status::Thread);
    }
    Ok(&p.window)
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_open(
    config: *const Config,
    config_size: u32,
    message_size: u32,
    return_size: u32,
    producer: *mut *mut Producer,
    consumer: *mut *mut Consumer<'_>,
) -> u32 {
    boundary(|| {
        if config_size != size_of::<Config>() as u32
            || message_size != size_of::<Message>() as u32
            || return_size != size_of::<Returned>() as u32
        {
            return Err(Status::Size);
        }
        required(config.cast_mut())?;
        required(producer)?;
        required(consumer)?;
        let config = unsafe { config.read() };
        let window = Window::new(config)?;
        let detached = Arc::new(AtomicBool::new(false));
        // 堆地址不变，直到 detach 释放 receiver 并确认。其间仅共享借用。
        let p = Box::into_raw(Box::new(Producer {
            thread: current().id(),
            window,
            detached: detached.clone(),
            #[cfg(target_os = "macos")]
            route: std::cell::RefCell::new(route::Slot::new()?),
        }));
        let receiver = unsafe { &*p }
            .window
            .receiver()
            .expect("新建窗口只绑定一个接收端");
        let c = Box::new(Consumer {
            thread: None,
            receiver,
            capacity: config.bytes,
            detached,
        });
        unsafe {
            producer.write(p);
            consumer.write(Box::into_raw(c));
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_post(
    p: *const Producer,
    message: *const Message,
    data: *const u8,
    length: u32,
    sequence: *mut u64,
    replaced: *mut u64,
) -> u32 {
    boundary(|| {
        let window = unsafe { owner(p)? };
        required(message.cast_mut())?;
        required(sequence)?;
        required(replaced)?;
        if length > window.config.bytes {
            return Err(Status::Limit);
        }
        let buffer = Buffer::copy(unsafe { input(data, length)? })?;
        let message = unsafe { message.read() };
        let posted = window.post(message, buffer).map_err(|(error, _)| error)?;
        #[cfg(target_os = "macos")]
        unsafe { &*p }
            .route
            .borrow_mut()
            .posted(posted.ticket.sequence(), message, length);
        unsafe {
            sequence.write(posted.ticket.sequence());
            replaced.write(posted.replaced.map_or(0, |r| r.sequence));
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_cancel(p: *const Producer, target: Target, sequence: u64) -> u32 {
    boundary(|| {
        let w = unsafe { owner(p)? };
        if target != w.config.target {
            return Err(Status::Stale);
        }
        w.cancel(&Ticket {
            owner: w.owner.clone(),
            sequence,
        })?;
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_close(p: *const Producer) -> u32 {
    boundary(|| {
        unsafe { owner(p)? }.close();
        #[cfg(target_os = "macos")]
        unsafe { &*p }.route.borrow_mut().stop();
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_reclaim(
    p: *const Producer,
    items: *mut Returned,
    capacity: u32,
    count: *mut u32,
    remaining: *mut u32,
) -> u32 {
    boundary(|| {
        let w = unsafe { owner(p)? };
        required(count)?;
        required(remaining)?;
        required(items)?;
        if capacity < w.config.slots {
            return Err(Status::Size);
        }
        let (released, left) = w.reclaim()?;
        #[cfg(target_os = "macos")]
        unsafe { &*p }.route.borrow_mut().reclaimed(&released);
        // 所有输出在回收前已检查，逐份记录至多为 slots。
        unsafe {
            ptr::copy_nonoverlapping(released.as_ptr(), items, released.len());
            count.write(released.len() as u32);
            remaining.write(left as u32);
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_take(
    c: *mut Consumer<'_>,
    message: *mut Message,
    data: *mut u8,
    capacity: u32,
    length: *mut u32,
    sequence: *mut u64,
) -> u32 {
    boundary(|| {
        required(c)?;
        required(message)?;
        required(length)?;
        required(sequence)?;
        required(data)?;
        let c = unsafe { &mut *c };
        if capacity < c.capacity {
            return Err(Status::Size);
        }
        if *c.thread.get_or_insert(current().id()) != current().id() {
            return Err(Status::Thread);
        }
        let delivery = c.receiver.try_next()?.ok_or(Status::Empty)?;
        let (header, bytes) = delivery.read().ok_or(Status::Stale)?;
        let id = delivery.sequence();
        let len = bytes.len();
        // 先复制，再竞争结算。失去资格时副本作废，不交付任何元数据。
        unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), data, len) };
        if !delivery.finish() {
            unsafe { data.write_bytes(0, len) };
            return Err(Status::Stale);
        }
        unsafe {
            message.write(header);
            length.write(len as u32);
            sequence.write(id);
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_detach(c: *mut Consumer<'_>) -> u32 {
    boundary(|| {
        required(c)?;
        if unsafe { &*c }.thread.is_some_and(|id| id != current().id()) {
            return Err(Status::Thread);
        }
        let c = unsafe { Box::from_raw(c) };
        let done = c.detached.clone();
        drop(c);
        done.store(true, SeqCst);
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_destroy(p: *mut Producer) -> u32 {
    boundary(|| {
        let w = unsafe { owner(p)? };
        if !unsafe { &*p }.detached.load(SeqCst) || !w.queue.poll()?.is_empty() {
            return Err(Status::Busy);
        }
        // 对端已结束借用，原件已逐份归还，仅创建线程可释放生产端。
        drop(unsafe { Box::from_raw(p) });
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_check_instant(data: *const u8, length: u32) -> u32 {
    boundary(|| {
        if length != 27 {
            return Err(Status::Encoding);
        }
        let text =
            std::str::from_utf8(unsafe { input(data, length)? }).map_err(|_| Status::Encoding)?;
        crate::calendar::instant(text).ok_or(Status::Encoding)?;
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_selection(
    version: u32,
    data: *const u8,
    length: u32,
    anchor: u32,
    focus: u32,
    anchor_byte: *mut u32,
    focus_byte: *mut u32,
) -> u32 {
    boundary(|| {
        if version != VERSION {
            return Err(Status::Version);
        }
        required(anchor_byte)?;
        required(focus_byte)?;
        let raw =
            std::str::from_utf8(unsafe { input(data, length)? }).map_err(|_| Status::Encoding)?;
        let units = anchor.min(focus) as usize..anchor.max(focus) as usize;
        let bytes = crate::text::byte_range(raw, units).ok_or(Status::Offset)?;
        let (a, b) = if anchor > focus {
            (bytes.end, bytes.start)
        } else {
            (bytes.start, bytes.end)
        };
        unsafe {
            anchor_byte.write(a as u32);
            focus_byte.write(b as u32);
        }
        Ok(())
    })
}
