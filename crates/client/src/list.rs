//! 每个列表、授权范围独占一份已加载顺序。分页由上层限制，本层没有取数或曝光入口。
//! Host 持有惯性、控件和业务状态。在同一 UI 段内取当前滚动位置、提交变化并应用校正。
use std::{collections::BTreeMap, ops::Range, rc::Rc};

mod heights;
use heights::Order;

/// key 是原类型化行键在本列表内的一一映射。删除重建换 instance。
/// kind 包含复用所需的结构和能力。修订覆盖实际内容和测量环境。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Row {
    pub key: u64,
    pub instance: u64,
    pub kind: u32,
    pub revision: u64,
}

#[derive(Clone, Copy)]
pub struct Limits {
    pub loaded: usize,
    pub expanded: usize,
    pub entities: usize,
    pub prepare: usize,
}

#[derive(Clone, Copy)]
pub struct View {
    pub offset: f64,
    pub height: f64,
}

#[derive(Clone, Debug)]
pub struct Binding {
    row: Row,
    token: Rc<()>,
}
impl PartialEq for Binding {
    fn eq(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.token, &other.token)
    }
}
impl Eq for Binding {}
impl Binding {
    pub fn row(&self) -> Row {
        self.row
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Limit,
    Duplicate(u64),
    Stale,
    Retained,
}

/// 先解绑旧实体的事件、资源、辅助语义和临时编辑，再按 kind 重用或创建。
/// 范围内顺序由 visible 及 Window::rows 给出，顺序变化不会单独换绑。
#[derive(Debug)]
pub struct Frame {
    pub visible: Range<usize>,
    pub offset: f64,
    pub total: f64,
    pub unbind: Vec<Binding>,
    pub bind: Vec<Binding>,
}

pub struct Window {
    limits: Limits,
    order: Order,
    visible: Range<usize>,
    live: BTreeMap<u64, Binding>,
}

impl Window {
    pub fn new(limits: Limits) -> Result<Self, Error> {
        if limits.loaded == 0 || limits.expanded == 0 || limits.entities == 0 {
            return Err(Error::Invalid);
        }
        Ok(Self {
            limits,
            order: Order::new(&[])?,
            visible: 0..0,
            live: BTreeMap::new(),
        })
    }

    pub fn rows(&self) -> &[Row] {
        &self.order.rows
    }
    /// 返回逻辑行顶和投影高度，二者可直接用作单行视口。
    /// 高度取相邻边界之差，浮点舍入后可能与原测量值不同。
    pub fn bounds(&self, index: usize) -> Option<(f64, f64)> {
        self.order.bounds(index)
    }
    /// 绑定仍有效，可用于测量与清理。离屏保留的实体也可能满足此条件。
    pub fn current(&self, b: &Binding) -> bool {
        self.live.get(&b.row.key) == Some(b)
    }

    /// 仅说明绑定在本次可见范围。实际曝光及操作资格由宿主另核。
    pub fn visible(&self, b: &Binding) -> bool {
        self.current(b)
            && self
                .order
                .index(b.row)
                .is_some_and(|i| self.visible.contains(&i))
    }

    /// 仅借用屏外已加载行，方向和预备取消由宿主确定。不产生实体或展示票。
    pub fn prepare(&self, range: Range<usize>) -> Result<&[Row], Error> {
        if range.len() > self.limits.prepare {
            return Err(Error::Limit);
        }
        if range.start < self.visible.end && self.visible.start < range.end {
            return Err(Error::Invalid);
        }
        self.rows().get(range).ok_or(Error::Invalid)
    }

    /// 仅当已加载顺序或环境变化时重建。输入给出每行这次有效的实高或估高。
    pub fn replace(
        &mut self,
        rows: &[(Row, f64)],
        now: View,
        held: &[Binding],
    ) -> Result<Frame, Error> {
        if rows.len() > self.limits.loaded {
            return Err(Error::Limit);
        }
        let anchor = self.order.anchor(now)?;
        let next = Order::new(rows)?;
        let corrected = next.restore(anchor, now);
        let old = std::mem::replace(&mut self.order, next);
        let result = self.display(corrected, held, true);
        if result.is_err() {
            self.order = old;
        }
        result
    }

    /// 只接当前绑定的测量结果。即使测量在更早时发起，也只用本次应用时的锚点。
    pub fn measure(
        &mut self,
        heights: &[(Binding, f64)],
        now: View,
        held: &[Binding],
    ) -> Result<Frame, Error> {
        if heights.len() > self.limits.entities {
            return Err(Error::Limit);
        }
        let anchor = self.order.anchor(now)?;
        let mut changes = BTreeMap::new();
        for (b, height) in heights {
            if !self.current(b) {
                return Err(Error::Stale);
            }
            if !height.is_finite() || *height <= 0. {
                return Err(Error::Invalid);
            }
            if changes.insert(b.row.key, *height).is_some() {
                return Err(Error::Duplicate(b.row.key));
            }
        }
        self.order.exchange(&mut changes);
        let result = self.display(self.order.restore(anchor, now), held, false);
        if result.is_err() {
            self.order.exchange(&mut changes);
        }
        result
    }

    /// 组字、拖拽等不可解绑的原实体由 Host 在每次应用时明确保留，仍占用实体预算。
    pub fn show(&mut self, now: View, held: &[Binding]) -> Result<Frame, Error> {
        self.display(now, held, false)
    }

    fn display(&mut self, now: View, held: &[Binding], replaced: bool) -> Result<Frame, Error> {
        let (offset, visible) = self.order.visible(now)?;
        if visible.len() > self.limits.expanded
            || held.len() > self.limits.entities
            || visible.len() > self.limits.entities
        {
            return Err(Error::Limit);
        }
        let mut frame = Frame {
            visible: visible.clone(),
            offset,
            total: self.order.total(),
            unbind: vec![],
            bind: vec![],
        };
        if !replaced
            && visible == self.visible
            && held.is_empty()
            && self.live.len() == visible.len()
        {
            return Ok(frame);
        }
        let mut next = BTreeMap::new();
        for b in held {
            if !self.current(b) {
                return Err(Error::Stale);
            }
            if self.order.index(b.row).is_none() {
                return Err(Error::Retained);
            }
            if next.insert(b.row.key, b.clone()).is_some() {
                return Err(Error::Duplicate(b.row.key));
            }
        }
        for &row in &self.order.rows[visible.clone()] {
            let b = match self.live.get(&row.key) {
                Some(b) if b.row == row => b.clone(),
                _ => {
                    let b = Binding {
                        row,
                        token: Rc::new(()),
                    };
                    frame.bind.push(b.clone());
                    b
                }
            };
            next.insert(row.key, b);
            if next.len() > self.limits.entities {
                return Err(Error::Limit);
            }
        }
        for (key, b) in &self.live {
            if next.get(key).is_none_or(|n| n.row != b.row) {
                frame.unbind.push(b.clone());
            }
        }
        self.visible = visible;
        self.live = next;
        Ok(frame)
    }
}

#[cfg(test)]
mod tests;
