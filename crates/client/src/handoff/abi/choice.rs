//! 一次挂载的候选不可变。按原引用接收一项激活，按整组选中顺序确认。
//! 原键只在打开时与初值逐字节对应，不跨调用借用页面或保留平台对象。
use super::{
    Message, Producer, Status, Target, ThreadId, Window, boundary,
    control::{self, Phase},
    current, input,
    list::Row,
    page_offset, required, state,
    texts::{Label, Record, installed},
};
use crate::{diff, native};
use std::{collections::BTreeMap, rc::Rc};

type Result<T> = std::result::Result<T, Status>;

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
    multiple: u32,
    disabled: u32,
    count: u32,
}

fn identity(f: &Frame) -> (Target, u64, u64) {
    (f.target, f.display, f.mount)
}

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
struct Mark {
    reference: u32,
    rank: u32,
    changes: u32,
}

struct Group {
    thread: ThreadId,
    owner: Rc<()>,
    frame: Frame,
    tree: diff::Window,
    phase: Phase,
    positions: BTreeMap<u32, usize>,
    marks: Vec<Mark>,
}

impl Group {
    fn fill(&self, selected: &[u32]) -> Result<Vec<Mark>> {
        if selected.len() > self.marks.len() || (self.frame.multiple == 0 && selected.len() != 1) {
            return Err(Status::Argument);
        }
        let mut next = self.marks.clone();
        for mark in &mut next {
            mark.rank = 0;
        }
        for (index, reference) in selected.iter().enumerate() {
            let pos = *self.positions.get(reference).ok_or(Status::Argument)?;
            if next[pos].rank != 0 {
                return Err(Status::Argument);
            }
            next[pos].rank = index as u32 + 1;
        }
        Ok(next)
    }

    fn change(
        &self,
        window: &Window,
        after: u64,
        message: Message,
        sequence: u64,
        checked: u32,
    ) -> Result<Vec<Mark>> {
        if checked > 1 {
            return Err(Status::Argument);
        }
        let f = &self.frame;
        if f.disabled != 0
            || message.target != f.target
            || message.mount != f.mount
            || message.motion != 0
            || sequence <= after
            || sequence > window.sequence.get()
        {
            return Err(Status::Stale);
        }
        let reference = u32::try_from(message.source).map_err(|_| Status::Stale)?;
        let pos = *self.positions.get(&reference).ok_or(Status::Stale)?;
        let old = self.marks[pos].rank;
        if (old != 0) == (checked != 0) || (f.multiple == 0 && checked == 0) {
            return Err(Status::Stale);
        }
        if f.multiple == 0 {
            return self.fill(&[reference]);
        }

        // 勾选追加在当前值末尾，取消只前移后续已选项。候选声明顺序始终不变。
        let mut next = self.marks.clone();
        if old == 0 {
            next[pos].rank = next.iter().map(|m| m.rank).max().unwrap_or(0) + 1;
        } else {
            next[pos].rank = 0;
            for m in &mut next {
                if m.rank > old {
                    m.rank -= 1;
                }
            }
        }
        Ok(next)
    }

    fn stage(&mut self, mut next: Vec<Mark>) -> Result<()> {
        let f = &self.frame;
        let revision = f.revision.checked_add(1).ok_or(Status::Limit)?;
        let mut nodes = Vec::with_capacity(1 + next.len());
        nodes.push(diff::Node {
            reference: f.input,
            key: f.input.into(),
            parent: None,
            kind: 1,
            mount: f.mount,
            content: None,
            paint: None,
            semantics: Some(f.label.reference.into()),
            action: None,
            hit: None,
            geometry: None,
            measure: None,
            reads: Box::new([f.state]),
        });
        for mark in &mut next {
            mark.changes = 0;
            let reference = mark.reference;
            let checked = u64::from(mark.rank != 0);
            let enabled = f.disabled == 0;
            nodes.push(diff::Node {
                reference,
                key: reference.into(),
                parent: Some(0),
                kind: 2 + f.multiple,
                mount: f.mount,
                content: Some(reference.into()),
                paint: Some(checked),
                semantics: Some(checked),
                action: enabled.then_some(f.event.into()),
                hit: enabled.then_some(reference.into()),
                geometry: None,
                measure: None,
                reads: Box::new([]),
            });
        }
        let proposal = diff::Frame {
            window: f.target.window,
            revision,
            base: (f.revision != 0).then_some(f.revision),
            nodes: nodes.into_boxed_slice(),
            effects: Box::new([]),
        };
        let (pending, ()) = self
            .tree
            .prepare(&proposal, |patch| {
                for update in patch.updates.iter().filter(|u| u.index != 0) {
                    next[update.index - 1].changes = state::flags(update);
                }
            })
            .map_err(|_| Status::Stale)?;
        self.phase = Phase::Pending(pending);
        self.frame.revision = revision;
        self.marks = next;
        Ok(())
    }

    // 两个数组均按原候选位置，不以标签、行号或选中数量代替原引用和次序。
    fn matches(&self, marks: &[Mark], checked: &[u8]) -> bool {
        self.marks == marks
            && marks.len() == checked.len()
            && marks
                .iter()
                .zip(checked)
                .all(|(m, &b)| b == u8::from(m.rank != 0))
    }
}

unsafe fn instance<'a>(handle: *mut Group) -> Result<&'a mut Group> {
    required(handle)?;
    if unsafe { (*handle).thread } != current().id() {
        return Err(Status::Thread);
    }
    Ok(unsafe { &mut *handle })
}

unsafe fn bound<'a>(
    p: *const Producer,
    handle: *mut Group,
    frame: *const Frame,
    size: u32,
) -> Result<(&'a Window, &'a mut Group)> {
    let (window, current) = unsafe { control::context(p, frame, size, identity)? };
    let group = unsafe { instance(handle)? };
    if !Rc::ptr_eq(&group.owner, &window.owner) || group.frame != current {
        return Err(Status::Stale);
    }
    Ok((window, group))
}

unsafe fn original<'a>(marks: *const Mark, stride: u32, count: u32) -> Result<&'a [Mark]> {
    if stride != size_of::<Mark>() as u32 {
        return Err(Status::Size);
    }
    if count == 0 {
        return Ok(&[]);
    }
    required(marks.cast_mut())?;
    // count 仅取已经核齐的原帧项数。
    Ok(unsafe { std::slice::from_raw_parts(marks, count as usize) })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_choice_open(
    p: *const Producer,
    frame: *mut Frame,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    rows: *mut Row,
    row_size: u32,
    marks: *mut Mark,
    mark_size: u32,
    capacity: u32,
    out: *mut *mut Group,
) -> u32 {
    boundary(|| {
        let (window, mut f) = unsafe { control::context(p, frame, size, identity)? };
        if f.revision != 0 {
            return Err(Status::Stale);
        }
        if row_size != size_of::<Row>() as u32 || mark_size != size_of::<Mark>() as u32 {
            return Err(Status::Size);
        }
        required(out)?;
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let record = f.installation;
        let read = |i: &native::Installation<'_>| {
            if i.host.target != control::TARGET {
                return Err(Status::Unverified);
            }
            let host = native::Host {
                capabilities: native::Capabilities {
                    content: true,
                    state: true,
                    choice_input: true,
                    disabled: true,
                    ..Default::default()
                },
                ..*i.host
            };
            let now = native::Installation { host: &host, ..*i };
            let pages = native::admit(&now, manifest, &[page]).map_err(|_| Status::Unverified)?;
            let Ok(native::View::ChoiceInput(s)) = pages.open(&now, 1) else {
                return Err(Status::Unverified);
            };
            if s.options.len() > capacity as usize {
                return Err(Status::Size);
            }
            f.state = s.state;
            f.initial = s.initial;
            f.read = s.read;
            f.input = s.input;
            f.event = s.event;
            f.label = Label {
                reference: s.label.reference,
                offset: page_offset(page, s.label.value)?,
                length: s.label.value.len() as u32,
            };
            f.multiple = (s.kind == native::ChoiceKind::Checkbox).into();
            f.disabled_ref = s.disabled.map_or(0, |d| d.reference);
            f.disabled = s.disabled.is_some_and(|d| d.value).into();
            f.count = s.options.len() as u32;
            let mut rows = Vec::with_capacity(s.options.len());
            let mut initial = Vec::with_capacity(s.options.len());
            let ranks: BTreeMap<_, _> = s.selected.into_iter().zip(1u32..).collect();
            for item in s.options {
                rows.push(Row::from_page(page, item.reference, item.key, item.label)?);
                initial.push(Mark {
                    reference: item.reference,
                    rank: ranks.get(item.key).copied().unwrap_or(0),
                    changes: 0,
                });
            }
            Ok((rows, initial))
        };
        let (items, initial) = unsafe { installed(&record, size_of::<Record>() as u32, read)? };
        if f.count != 0 {
            required(rows)?;
            required(marks)?;
        }
        let mut group = Box::new(Group {
            thread: current().id(),
            owner: window.owner.clone(),
            frame: f,
            tree: diff::Window::new(f.target.window),
            phase: Phase::Closed,
            positions: initial
                .iter()
                .enumerate()
                .map(|(i, m)| (m.reference, i))
                .collect(),
            marks: Vec::new(),
        });
        group.stage(initial)?;
        unsafe {
            if !items.is_empty() {
                rows.copy_from_nonoverlapping(items.as_ptr(), items.len());
                marks.copy_from_nonoverlapping(group.marks.as_ptr(), items.len());
            }
            frame.write(group.frame);
            out.write(Box::into_raw(group));
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_choice_propose(
    p: *const Producer,
    handle: *mut Group,
    frame: *mut Frame,
    size: u32,
    message: *const Message,
    sequence: u64,
    checked: u32,
    fill: *const u32,
    length: u32,
    marks: *mut Mark,
    mark_size: u32,
    capacity: u32,
) -> u32 {
    boundary(|| {
        let (window, group) = unsafe { bound(p, handle, frame, size)? };
        let after = group.phase.after()?;
        let count = group.frame.count;
        if capacity < count {
            return Err(Status::Size);
        }
        if unsafe { original(marks, mark_size, count)? } != group.marks {
            return Err(Status::Stale);
        }
        let next = if message.is_null() {
            if sequence != 0 || checked != 0 || length > count {
                return Err(Status::Argument);
            }
            let refs = if length == 0 {
                &[][..]
            } else {
                required(fill.cast_mut())?;
                unsafe { std::slice::from_raw_parts(fill, length as usize) }
            };
            group.fill(refs)?
        } else {
            if length != 0 || !fill.is_null() {
                return Err(Status::Argument);
            }
            required(message.cast_mut())?;
            group.change(window, after, unsafe { message.read() }, sequence, checked)?
        };
        group.stage(next)?;
        unsafe {
            if count != 0 {
                marks.copy_from_nonoverlapping(group.marks.as_ptr(), count as usize);
            }
            frame.write(group.frame);
        }
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_choice_finish(
    p: *const Producer,
    handle: *mut Group,
    frame: *const Frame,
    size: u32,
    marks: *const Mark,
    mark_size: u32,
    checked: *const u8,
    count: u32,
    applied: u32,
) -> u32 {
    boundary(|| {
        let (window, group) = unsafe { bound(p, handle, frame, size)? };
        if !matches!(group.phase, Phase::Pending(_)) {
            return Err(Status::Stale);
        }
        if applied == 1 {
            if count != group.frame.count {
                group.phase = Phase::Closed;
                return Err(Status::Size);
            }
            let original = unsafe { original(marks, mark_size, count)? };
            let actual = unsafe { input(checked, count)? };
            if !group.matches(original, actual) {
                group.phase = Phase::Closed;
                return Err(Status::Stale);
            }
        }
        group.phase.finish(window, &group.tree, applied)
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_choice_release(handle: *mut Group) -> u32 {
    boundary(|| {
        unsafe {
            instance(handle)?;
            drop(Box::from_raw(handle));
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests;
