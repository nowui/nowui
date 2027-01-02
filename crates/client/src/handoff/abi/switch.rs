//! 一个原窗挂载持有一份已核绑定。只保存值和来源，名称仍按原页偏移读取。
//! 发送与确认分开，未确认的帧不能派发。拒交后停用本次挂载。
use super::{
    Message, Producer, SeqCst, Status, Target, ThreadId, Window, boundary, current, input, owner,
    page_offset, required,
    state::changes,
    texts::{Label, Record, installed},
};
use crate::{diff, native};
use std::rc::Rc;

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
struct Frame {
    installation: Record,
    target: Target,
    display: u64,
    mount: u64,
    revision: u64,
    state: u32,
    initial: u32,
    input: u32,
    read: u32,
    event: u32,
    disabled_ref: u32,
    label: Label,
    checked: u32,
    disabled: u32,
    changes: u32,
}

enum Phase {
    Pending(diff::Pending),
    Ready { after: u64 },
    Closed,
}

struct Switch {
    thread: ThreadId,
    owner: Rc<()>,
    tree: diff::Window,
    frame: Frame,
    phase: Phase,
}

impl Switch {
    fn propose(&mut self, checked: bool) -> Result<Frame, Status> {
        let f = &mut self.frame;
        let revision = f.revision.checked_add(1).ok_or(Status::Limit)?;
        let enabled = f.disabled == 0;
        let node = diff::Node {
            reference: f.input,
            parent: None,
            key: f.input.into(),
            kind: 1,
            mount: f.mount,
            content: None,
            paint: Some(checked.into()),
            semantics: Some(checked.into()),
            action: enabled.then_some(f.event.into()),
            hit: enabled.then_some(f.input.into()),
            geometry: None,
            measure: None,
            reads: Box::new([f.state]),
        };
        let proposal = diff::Frame {
            window: f.target.window,
            revision,
            base: (f.revision != 0).then_some(f.revision),
            nodes: Box::new([node]),
            effects: Box::new([]),
        };
        let (pending, flags) = self
            .tree
            .prepare(&proposal, |patch| changes(&patch, 0))
            .map_err(|_| Status::Stale)?;
        self.phase = Phase::Pending(pending);
        f.checked = checked.into();
        f.changes = flags;
        f.revision = revision;
        Ok(*f)
    }

    fn change(
        &mut self,
        window: &Window,
        checked: u32,
        message: Option<Message>,
        sequence: u64,
    ) -> Result<Frame, Status> {
        let after = match self.phase {
            Phase::Ready { after } => after,
            Phase::Pending(_) => return Err(Status::Busy),
            Phase::Closed => return Err(Status::Closed),
        };
        if checked > 1 {
            return Err(Status::Argument);
        }
        if let Some(m) = message {
            let f = &self.frame;
            if f.disabled != 0
                || f.checked == checked
                || m.target != f.target
                || m.mount != f.mount
                || m.source != u64::from(f.event)
                || m.motion != 0
                || sequence <= after
                || sequence > window.sequence.get()
            {
                return Err(Status::Stale);
            }
        } else if sequence != 0 {
            return Err(Status::Argument);
        }
        self.propose(checked == 1)
    }

    fn finish(&mut self, window: &Window, applied: u32) -> Result<(), Status> {
        if applied > 1 {
            return Err(Status::Argument);
        }
        let previous = std::mem::replace(&mut self.phase, Phase::Closed);
        let Phase::Pending(pending) = previous else {
            self.phase = previous;
            return Err(Status::Stale);
        };
        if applied == 1 {
            self.tree.confirm(pending).map_err(|_| Status::Stale)?;
            // 包括同值回填。此前已入队的动作不能在新帧下重新取票。
            self.phase = Phase::Ready {
                after: window.sequence.get(),
            };
        }
        Ok(())
    }
}

unsafe fn context<'a>(
    p: *const Producer,
    f: *const Frame,
    size: u32,
) -> Result<(&'a Window, Frame), Status> {
    if size != size_of::<Frame>() as u32 {
        return Err(Status::Size);
    }
    let window = unsafe { owner(p)? };
    required(f.cast_mut())?;
    let frame = unsafe { f.read() };
    if window.config.target != frame.target || frame.display == 0 || frame.mount == 0 {
        return Err(Status::Stale);
    }
    if window.queue.closed.load(SeqCst) {
        return Err(Status::Closed);
    }
    Ok((window, frame))
}

unsafe fn instance<'a>(handle: *mut Switch) -> Result<&'a mut Switch, Status> {
    required(handle)?;
    if unsafe { (*handle).thread } != current().id() {
        return Err(Status::Thread);
    }
    Ok(unsafe { &mut *handle })
}

unsafe fn bound<'a>(
    p: *const Producer,
    handle: *mut Switch,
    f: *const Frame,
    size: u32,
) -> Result<(&'a Window, &'a mut Switch), Status> {
    let (w, frame) = unsafe { context(p, f, size)? };
    let s = unsafe { instance(handle)? };
    if !Rc::ptr_eq(&w.owner, &s.owner) || frame != s.frame {
        return Err(Status::Stale);
    }
    Ok((w, s))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_switch_open(
    p: *const Producer,
    frame: *mut Frame,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    out: *mut *mut Switch,
) -> u32 {
    boundary(|| {
        required(out)?;
        let (window, mut f) = unsafe { context(p, frame, size)? };
        if f.revision != 0 {
            return Err(Status::Stale);
        }
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let read = |i: &native::Installation<'_>| {
            #[cfg(target_os = "macos")]
            let target = native::Target::MacOs;
            #[cfg(target_os = "ios")]
            let target = native::Target::Ios;
            if i.host.target != target {
                return Err(Status::Unverified);
            }
            let host = native::Host {
                capabilities: native::Capabilities {
                    content: true,
                    state: true,
                    switch_input: true,
                    disabled: true,
                    ..Default::default()
                },
                ..*i.host
            };
            let now = native::Installation { host: &host, ..*i };
            let pages = native::admit(&now, manifest, &[page]).map_err(|_| Status::Unverified)?;
            let Ok(native::View::SwitchInput(s)) = pages.open(&now, 1) else {
                return Err(Status::Unverified);
            };
            f.state = s.state;
            f.initial = s.initial.reference;
            f.input = s.input;
            f.read = s.read;
            f.event = s.event;
            f.disabled_ref = s.disabled.map_or(0, |d| d.reference);
            f.disabled = s.disabled.is_some_and(|d| d.value).into();
            f.label = Label {
                reference: s.label.reference,
                offset: page_offset(page, s.label.value)?,
                length: s.label.value.len() as u32,
            };
            Ok(s.initial.value)
        };
        let initial = unsafe { installed(&f.installation, size_of::<Record>() as u32, read)? };
        let mut s = Box::new(Switch {
            thread: current().id(),
            owner: window.owner.clone(),
            tree: diff::Window::new(f.target.window),
            frame: f,
            phase: Phase::Closed,
        });
        let first = s.propose(initial)?;
        unsafe {
            frame.write(first);
            out.write(Box::into_raw(s));
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_switch_propose(
    p: *const Producer,
    handle: *mut Switch,
    frame: *mut Frame,
    size: u32,
    checked: u32,
    message: *const Message,
    sequence: u64,
) -> u32 {
    boundary(|| {
        let (window, s) = unsafe { bound(p, handle, frame, size)? };
        let message = if message.is_null() {
            None
        } else {
            required(message.cast_mut())?;
            Some(unsafe { message.read() })
        };
        let proposal = s.change(window, checked, message, sequence)?;
        unsafe { frame.write(proposal) };
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_switch_finish(
    p: *const Producer,
    handle: *mut Switch,
    frame: *const Frame,
    size: u32,
    applied: u32,
) -> u32 {
    boundary(|| {
        let (window, s) = unsafe { bound(p, handle, frame, size)? };
        s.finish(window, applied)
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_switch_release(handle: *mut Switch) -> u32 {
    boundary(|| {
        unsafe {
            instance(handle)?;
            drop(Box::from_raw(handle));
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handoff::{Buffer, Config, VERSION};

    #[test]
    fn silent_fill_expires_queued_action_even_if_properties_match() {
        let target = Target {
            window: 1,
            generation: 2,
        };
        let window = Window::new(Config {
            version: VERSION,
            size: size_of::<Config>() as u32,
            target,
            slots: 1,
            bytes: 1,
        })
        .unwrap();
        let mut receiver = window.receiver().unwrap();
        // 只测准入后的帧转换。C 帧的字段均为整数或定长字节，按头文件约定清零。
        let frame = Frame {
            target,
            display: 1,
            mount: 1,
            state: 1,
            input: 2,
            event: 3,
            ..unsafe { std::mem::zeroed() }
        };
        let mut s = Switch {
            thread: current().id(),
            owner: window.owner.clone(),
            tree: diff::Window::new(target.window),
            frame,
            phase: Phase::Closed,
        };
        assert!(s.propose(false).is_ok());
        assert!(s.finish(&window, 1).is_ok());
        let message = Message {
            target,
            source: 3,
            mount: 1,
            motion: 0,
            micros: 1,
        };
        let mut send = || {
            let sent = window.post(message, Buffer::copy(&[1]).unwrap()).unwrap();
            let item = receiver.try_next().unwrap().unwrap();
            let sequence = item.sequence();
            assert_eq!(sequence, sent.ticket.sequence());
            assert!(item.finish());
            assert_eq!(window.reclaim().unwrap().0.len(), 1);
            sequence
        };
        let old = send();
        let same = s.change(&window, 0, None, 0).ok().unwrap();
        assert_eq!((same.revision, same.changes), (2, 0));
        assert!(s.finish(&window, 1).is_ok());
        assert!(matches!(
            s.change(&window, 1, Some(message), old),
            Err(Status::Stale)
        ));
        let fresh = send();
        assert!(matches!(
            s.change(&window, 2, Some(message), fresh),
            Err(Status::Argument)
        ));
        assert!(s.change(&window, 1, Some(message), fresh).is_ok());
        assert!(matches!(s.change(&window, 0, None, 0), Err(Status::Busy)));
        assert!(s.finish(&window, 0).is_ok());
        assert!(matches!(s.change(&window, 0, None, 0), Err(Status::Closed)));
    }
}
