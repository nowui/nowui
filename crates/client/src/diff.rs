//! 每个窗口独占一份已确认的完整树。输入为受信同步段的最终值，引用回指同版清单。
//! 仅计算差量。Host 在同一 UI 线程静默应用，整批确认后才允许事件和独立动作。
use std::{cell::RefCell, collections::BTreeMap, marker::PhantomData, rc::Rc};

pub const MAX_NODES: usize = 512;
pub const MAX_EFFECTS: usize = 512;
pub const MAX_READS: usize = 4096;

/// parent 指向本帧中更早的父节点。兄弟按输入顺序放置。
/// 各属性为不可变值的标识，None 表示清除。测量标识须覆盖文字、固有比例等
/// 实际尺寸依赖。固定外框换图且无其他影响时只换 paint。
#[derive(Clone, Debug)]
pub struct Node {
    pub reference: u32,
    pub parent: Option<usize>,
    pub key: u64,
    pub kind: u32,
    pub mount: u64,
    pub content: Option<u64>,
    pub paint: Option<u64>,
    pub semantics: Option<u64>,
    pub action: Option<u64>,
    pub hit: Option<u64>,
    pub geometry: Option<u64>,
    pub measure: Option<u64>,
    /// 当前分支实际读取的来源。换分支时即使可见属性相同也要替换。
    pub reads: Box<[u32]>,
}

pub struct Frame {
    /// 本次窗口实例，不复用已关闭窗口的编号。
    pub window: u64,
    pub revision: u64,
    /// Host 缺少基线时给 None 请求全量重建。
    pub base: Option<u64>,
    pub nodes: Box<[Node]>,
    /// 独立激活、焦点、动画或取消的原引用，按发生顺序逐份保留。
    pub effects: Box<[u32]>,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub struct Changes {
    pub moved: bool,
    pub content: bool,
    pub paint: bool,
    pub semantics: bool,
    pub action: bool,
    pub hit: bool,
    pub geometry: bool,
    pub measure: bool,
}

pub struct Update {
    pub index: usize,
    /// None 为全量插入。其余仅应用 changes 指明的属性，未提及的保持原值。
    pub previous: Option<usize>,
    pub changes: Changes,
}

/// 下标均指向不可变快照，不能当成边改边移的宿主数组下标。
pub struct Patch<'a> {
    pub base: Option<u64>,
    pub revision: u64,
    pub previous: &'a [Node],
    pub nodes: &'a [Node],
    /// 先子后父。全量重建时由 Host 直接替换整树。
    pub removed: Vec<usize>,
    pub updates: Vec<Update>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Busy,
    Stale,
    Limit,
    Invalid { reference: u32 },
    Duplicate { first: u32, second: u32 },
    Resync,
}

#[derive(Default)]
struct State {
    revision: u64,
    nodes: Option<Box<[Node]>>,
}
pub(crate) struct Pending {
    window: u64,
    revision: u64,
    nodes: Box<[Node]>,
}
pub struct Window {
    id: u64,
    state: RefCell<State>,
    local: PhantomData<Rc<()>>,
}

impl Window {
    pub fn new(id: u64) -> Self {
        Self {
            id,
            state: RefCell::default(),
            local: PhantomData,
        }
    }

    /// 确认函数只应用结构和属性。失败或中断使基线失效，下一次用更新修订重建。
    /// 独立动作仅在成功返回时按序交出一次。调用方保有失败帧和未执行动作。
    pub fn apply<'a>(
        &self,
        frame: &'a Frame,
        install: impl FnOnce(Patch<'_>) -> bool,
    ) -> Result<&'a [u32], Error> {
        let (pending, ok) = self.prepare(frame, install)?;
        if !ok {
            return Err(Error::Resync);
        }
        self.confirm(pending)?;
        Ok(&frame.effects)
    }

    pub(crate) fn prepare<R>(
        &self,
        frame: &Frame,
        send: impl FnOnce(Patch<'_>) -> R,
    ) -> Result<(Pending, R), Error> {
        let mut state = self.state.try_borrow_mut().map_err(|_| Error::Busy)?;
        if self.id == 0
            || self.id != frame.window
            || frame.revision <= state.revision
            || frame.base.is_some_and(|b| {
                b >= frame.revision || (state.nodes.is_some() && b != state.revision)
            })
        {
            return Err(Error::Stale);
        }
        validate(frame)?;
        let old = state.nodes.take();
        let base = frame.base.filter(|_| old.is_some());
        let previous = if base.is_some() {
            old.as_deref().unwrap_or_default()
        } else {
            &[]
        };
        state.revision = frame.revision;
        let result = send(diff(base, previous, frame));
        Ok((
            Pending {
                window: self.id,
                revision: frame.revision,
                nodes: frame.nodes.clone(),
            },
            result,
        ))
    }
    pub(crate) fn confirm(&self, pending: Pending) -> Result<(), Error> {
        let mut state = self.state.try_borrow_mut().map_err(|_| Error::Busy)?;
        if self.id != pending.window || state.revision != pending.revision || state.nodes.is_some()
        {
            return Err(Error::Stale);
        }
        state.nodes = Some(pending.nodes);
        Ok(())
    }

    /// 返回已确认修订及命中节点下标。未同步时不得把缺失的订阅解释为空。
    pub fn affected(&self, source: u32) -> Result<(u64, Vec<usize>), Error> {
        let state = self.state.try_borrow().map_err(|_| Error::Busy)?;
        let nodes = state.nodes.as_deref().ok_or(Error::Resync)?;
        Ok((
            state.revision,
            nodes
                .iter()
                .enumerate()
                .filter_map(|(i, n)| n.reads.contains(&source).then_some(i))
                .collect(),
        ))
    }
}

fn validate(frame: &Frame) -> Result<(), Error> {
    if frame.nodes.len() > MAX_NODES || frame.effects.len() > MAX_EFFECTS {
        return Err(Error::Limit);
    }
    if frame.effects.contains(&0) {
        return Err(Error::Invalid { reference: 0 });
    }
    let mut keys = BTreeMap::new();
    let mut remaining = MAX_READS;
    for (index, n) in frame.nodes.iter().enumerate() {
        if n.reads.len() > remaining {
            return Err(Error::Limit);
        }
        remaining -= n.reads.len();
        if n.reference == 0
            || n.kind == 0
            || n.mount == 0
            || n.parent.is_some_and(|p| p >= index)
            || n.reads.contains(&0)
        {
            return Err(Error::Invalid {
                reference: n.reference,
            });
        }
        if let Some(first) = keys.insert((n.parent, n.key), n.reference) {
            return Err(Error::Duplicate {
                first,
                second: n.reference,
            });
        }
    }
    Ok(())
}

fn positions(nodes: &[Node]) -> Vec<usize> {
    let mut next = vec![0; nodes.len() + 1];
    nodes
        .iter()
        .map(|n| {
            let pos = &mut next[n.parent.unwrap_or(nodes.len())];
            let ordinal = *pos;
            *pos += 1;
            ordinal
        })
        .collect()
}

fn diff<'a>(base: Option<u64>, old: &'a [Node], frame: &'a Frame) -> Patch<'a> {
    let nodes = &frame.nodes;
    let keys: BTreeMap<_, _> = old
        .iter()
        .enumerate()
        .map(|(i, n)| ((n.parent, n.key), i))
        .collect();
    let before = positions(old);
    let after = positions(nodes);
    let mut retained = vec![None; old.len()];
    let mut updates: Vec<Update> = Vec::with_capacity(nodes.len());
    for (index, n) in nodes.iter().enumerate() {
        // 父级换代时，即使子键相同也不得接回旧实例。
        let previous = match n.parent {
            None => keys.get(&(None, n.key)),
            Some(p) => updates[p]
                .previous
                .and_then(|parent| keys.get(&(Some(parent), n.key))),
        }
        .copied()
        .filter(|&i| old[i].kind == n.kind && old[i].mount == n.mount);
        let changes = if let Some(i) = previous {
            retained[i] = Some(index);
            let a = &old[i];
            Changes {
                moved: before[i] != after[index],
                content: a.content != n.content,
                paint: a.paint != n.paint,
                semantics: a.semantics != n.semantics,
                action: a.action != n.action,
                hit: a.hit != n.hit,
                geometry: a.geometry != n.geometry,
                measure: a.measure != n.measure,
            }
        } else {
            Changes::default()
        };
        updates.push(Update {
            index,
            previous,
            changes,
        });
    }
    let mut removed = Vec::new();
    for (i, n) in old.iter().enumerate().rev() {
        if retained[i].is_none() {
            removed.push(i);
            if let Some(parent) = n.parent.and_then(|p| retained[p]) {
                updates[parent].changes.measure = true;
            }
        }
    }
    // 反向一次传播到祖先，不沿每个变化节点重复向上走。
    for (i, n) in nodes.iter().enumerate().rev() {
        let u = &updates[i];
        if (u.previous.is_none() || u.changes.measure || u.changes.moved || u.changes.geometry)
            && let Some(p) = n.parent
        {
            updates[p].changes.measure = true;
        }
    }
    updates.retain(|u| u.previous.is_none() || u.changes != Changes::default());
    Patch {
        base,
        revision: frame.revision,
        previous: old,
        nodes,
        removed,
        updates,
    }
}

#[cfg(test)]
mod tests;
