//! 单次调用只读取当前安装与帧。两次调用间只保留已核计划、独占实例和原样发出的帧。
//! 测量、修改控件和确认全部由宿主分步驱动，Rust 不反调宿主。
use super::{
    Message, Status, Target, ThreadId, boundary, current, input, required,
    texts::{Label, Record, installed},
};
use crate::{
    diff, layout,
    native::{
        self,
        instance::{Binding, Click, Core, Error, Measurement, Stamp},
    },
};
use std::{mem::size_of, ptr};

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
struct Measured {
    environment: u64,
    width: f64,
    height: f64,
    first: f64,
    last: f64,
}
impl Measured {
    fn leaf(&self, exact: bool) -> layout::Leaf {
        layout::Leaf {
            environment: self.environment,
            intrinsic: [self.width, self.height],
            width: layout::Axis {
                min: self.width,
                max: exact.then_some(self.width),
            },
            first: self.first,
            last: self.last,
        }
    }
}
#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
struct Frame {
    installation: Record,
    target: Target,
    display: u64,
    mount: u64,
    environment: u64,
    revision: u64,
    page: u32,
    button: u32,
    action: u32,
    read: u32,
    message: Message,
    sequence: u64,
    text: Label,
    title: Label,
    width: f64,
    height: f64,
    gap: f64,
    measured_text: Measured,
    measured_button: Measured,
    button_y: f64,
    text_changes: u32,
    button_changes: u32,
}
struct Handle {
    thread: ThreadId,
    pages: native::Admitted<'static>,
    core: Option<Core>,
    issued: Option<Frame>,
}
type Result<T> = std::result::Result<T, Status>;
impl From<Error> for Status {
    fn from(e: Error) -> Self {
        match e {
            Error::Closed => Self::Closed,
            Error::Busy => Self::Busy,
            Error::Stale | Error::Diff(_) => Self::Stale,
            Error::Measure => Self::Argument,
            _ => Self::Unverified,
        }
    }
}

unsafe fn owner<'a>(handle: *mut Handle) -> Result<&'a mut Handle> {
    required(handle)?;
    if unsafe { (*handle).thread } != current().id() {
        return Err(Status::Thread);
    }
    Ok(unsafe { &mut *handle })
}
unsafe fn with_frame<T>(
    frame: *const Frame,
    size: u32,
    run: impl FnOnce(&Frame, Binding, &native::Installation<'_>) -> Result<T>,
) -> Result<T> {
    if size != size_of::<Frame>() as u32 {
        return Err(Status::Size);
    }
    required(frame.cast_mut())?;
    let f = unsafe { &*frame };
    let select = |i: &native::Installation<'_>| {
        if i.host.target != native::Target::MacOs {
            return Err(Status::Unverified);
        }
        let host = native::Host {
            target: i.host.target,
            limits: i.host.limits,
            capabilities: native::Capabilities {
                state: true,
                button: true,
                ..i.host.capabilities
            },
        };
        let b = Binding {
            target: f.target,
            installation: i.generation,
            display: f.display,
            mount: f.mount,
            environment: f.environment,
            page: f.page,
        };
        run(f, b, &native::Installation { host: &host, ..*i })
    };
    unsafe { installed(&f.installation, size_of::<Record>() as u32, select) }
}
fn view<'a>(
    pages: &'a native::Admitted<'_>,
    b: Binding,
    i: &native::Installation<'_>,
) -> Result<native::State<native::Label<'a>>> {
    match pages.open(i, b.page) {
        Ok(native::View::State(s)) => Ok(s),
        _ => Err(Status::Unverified),
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_state_open(
    f: *const Frame,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    out: *mut *mut Handle,
) -> u32 {
    boundary(|| {
        required(out)?;
        let raw = unsafe { input(manifest, manifest_length)? };
        let bytes = unsafe { input(page, page_length)? };
        let approve = |_: &Frame, b: Binding, i: &native::Installation<'_>| {
            let pages = native::admit(i, raw, &[bytes]).map_err(|_| Status::Unverified)?;
            view(&pages, b, i)?;
            let core = Some(Core::new(b)?);
            Ok(Box::new(Handle {
                thread: current().id(),
                pages: pages.into_owned(),
                core,
                issued: None,
            }))
        };
        let h = unsafe { with_frame(f, size, approve)? };
        unsafe { out.write(Box::into_raw(h)) };
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_state_begin(
    handle: *mut Handle,
    frame: *mut Frame,
    size: u32,
    click: u32,
    utf8: *mut u8,
    capacity: u32,
) -> u32 {
    boundary(|| {
        let h = unsafe { owner(handle)? };
        let c = h.core.as_mut().ok_or(Status::Closed)?;
        if c.busy() {
            return Err(Status::Busy);
        }
        if capacity < native::MAX.text_bytes as u32 {
            return Err(Status::Size);
        }
        required(utf8)?;
        let begin = |f: &Frame, b: Binding, i: &native::Installation<'_>| {
            let s = view(&h.pages, b, i)?;
            let event = match click {
                0 if f.revision == 0 && f.sequence == 0 => None,
                1 if f.action == s.event => Some(Click {
                    stamp: Stamp {
                        binding: b,
                        revision: f.revision,
                    },
                    message: f.message,
                    button: f.button,
                    sequence: f.sequence,
                }),
                _ => return Err(Status::Argument),
            };
            c.begin(b, &s, event)?;
            let scene = c.scene(&s)?;
            // 状态页已按每次出现核过总量，在首次写入前再按本次实际输出核容量。
            if scene.text.value.len() + s.label.value.len() > capacity as usize {
                c.discard();
                return Err(Status::Size);
            }
            let mut offset = 0;
            let mut copy = |v: &native::Label<'_>| {
                let length = v.value.len();
                unsafe { ptr::copy_nonoverlapping(v.value.as_ptr(), utf8.add(offset), length) };
                let label = Label {
                    reference: v.reference,
                    offset: offset as u32,
                    length: length as u32,
                };
                offset += length;
                label
            };
            Ok((
                scene.stamp.revision,
                s.read,
                s.button,
                s.event,
                copy(scene.text),
                copy(&s.label),
            ))
        };
        let data = unsafe { with_frame(frame, size, begin)? };
        let f = unsafe { &mut *frame };
        (f.revision, f.read, f.button, f.action, f.text, f.title) = data;
        h.issued = Some(*f);
        Ok(())
    })
}

pub(super) fn changes(p: &diff::Patch<'_>, index: usize) -> u32 {
    p.updates.iter().find(|u| u.index == index).map_or(0, flags)
}
pub(super) fn flags(u: &diff::Update) -> u32 {
    if u.previous.is_none() {
        return 1;
    }
    let c = &u.changes;
    [
        c.content,
        c.paint,
        c.semantics,
        c.geometry,
        c.hit,
        c.measure,
        c.action,
    ]
    .into_iter()
    .enumerate()
    .fold(0, |bits, (i, v)| bits | ((v as u32) << (i + 1)))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_state_propose(handle: *mut Handle, frame: *mut Frame, size: u32) -> u32 {
    boundary(|| {
        let h = unsafe { owner(handle)? };
        let c = h.core.as_mut().ok_or(Status::Closed)?;
        let propose = |f: &Frame, b: Binding, i: &native::Installation<'_>| {
            if c.stamp
                != (Stamp {
                    binding: b,
                    revision: f.revision,
                })
            {
                return Err(Status::Stale);
            }
            let s = view(&h.pages, b, i)?;
            let issued = h.issued.ok_or(Status::Stale)?;
            if *f
                != (Frame {
                    width: f.width,
                    height: f.height,
                    gap: f.gap,
                    measured_text: f.measured_text,
                    measured_button: f.measured_button,
                    ..issued
                })
            {
                return Err(Status::Stale);
            }
            let m = Measurement {
                size: [f.width, f.height],
                gap: f.gap,
                text: f.measured_text.leaf(true),
                button: f.measured_button.leaf(false),
            };
            c.propose(&s, m, |_, frames, p| {
                (frames[1].origin[1], changes(&p, 0), changes(&p, 1))
            })
            .map_err(Status::from)
        };
        let data = unsafe { with_frame(frame, size, propose)? };
        let f = unsafe { &mut *frame };
        (f.button_y, f.text_changes, f.button_changes) = data;
        h.issued = Some(*f);
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_state_finish(
    handle: *mut Handle,
    frame: *const Frame,
    size: u32,
    applied: u32,
) -> u32 {
    boundary(|| {
        let h = unsafe { owner(handle)? };
        let c = h.core.as_mut().ok_or(Status::Closed)?;
        let finish = |f: &Frame, b: Binding, i: &native::Installation<'_>| {
            let stamp = Stamp {
                binding: b,
                revision: f.revision,
            };
            if !c.busy() || c.stamp != stamp {
                return Err(Status::Stale);
            }
            match applied {
                0 => c.discard(),
                1 if c.proposed() => {
                    if h.issued.as_ref() != Some(f) {
                        return Err(Status::Stale);
                    }
                    view(&h.pages, b, i).inspect_err(|_| c.discard())?;
                    c.finish(Some(stamp))?;
                }
                _ => return Err(Status::Argument),
            }
            Ok(())
        };
        unsafe {
            with_frame(frame, size, finish)?;
        }
        h.issued = None;
        Ok(())
    })
}
#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_state_close(handle: *mut Handle) -> u32 {
    boundary(|| {
        let h = unsafe { owner(handle)? };
        h.core = None;
        h.issued = None;
        Ok(())
    })
}
#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_state_release(handle: *mut Handle) -> u32 {
    boundary(|| {
        if unsafe { owner(handle)? }.core.is_some() {
            return Err(Status::Busy);
        }
        drop(unsafe { Box::from_raw(handle) });
        Ok(())
    })
}
