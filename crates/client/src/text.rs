//! 窗口内合批。宿主保管原生段落，并在内容、约束或挂载变化时立即重新登记。
//! 不跨批缓存待测任务。已采用的段落随节点、窗口或依赖失效而释放。
use crate::layout::{Axis, Leaf};
use std::{ops::Range, rc::Rc};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Origin {
    pub page: u64,
    pub node: u64,
    pub mount: u64,
    pub revision: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Exact,
    Max,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Overflow {
    Clip,
    Ellipsis,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Dependency {
    Font(u64),
    Image(u64),
}

/// 字体、回退链和富文本修订均为引擎内不可混用的实际描述标识。
/// width 是本次排字使用的逻辑宽度，即使约束为 Max 也不能换宽应用。
#[derive(Clone, PartialEq)]
pub struct Input {
    pub engine: u64,
    pub environment: u64,
    pub raw: Box<str>,
    pub rich: u64,
    pub font: u64,
    pub fallback: u64,
    pub scale: f64,
    pub weight: u16,
    pub spacing: f64,
    pub language: Box<str>,
    pub rtl: bool,
    pub max_width: f64,
    pub width: f64,
    pub height: f64,
    pub width_mode: Mode,
    pub height_mode: Mode,
    pub lines: u32,
    pub overflow: Overflow,
    pub inline: Box<[[f64; 2]]>,
    pub sensitive: bool,
    /// 原文 UTF-8 半开区间。字素边界由宿主排版引擎核实。
    pub link: Option<Range<usize>>,
}

fn length(n: f64) -> bool {
    n.is_finite() && n >= 0.
}

impl Input {
    fn valid(&self) -> bool {
        self.engine != 0
            && self.environment != 0
            && self.font != 0
            && self.weight > 0
            && self.scale.is_finite()
            && self.scale > 0.
            && self.spacing.is_finite()
            && !self.language.is_empty()
            && self.lines > 0
            && length(self.width)
            && length(self.max_width)
            && self.width <= self.max_width
            && length(self.height)
            && self.inline.iter().flatten().copied().all(length)
            && self
                .link
                .as_ref()
                .is_none_or(|r| !r.is_empty() && self.raw.get(r.clone()).is_some())
    }
}

/// 半开区间的两个 UTF-16 位置必须都在标量边界。沿用原串，不做正规化。
pub fn byte_range(raw: &str, units: Range<usize>) -> Option<Range<usize>> {
    let mut offset = 0;
    let mut start = None;
    for (index, c) in raw.char_indices().chain(std::iter::once((raw.len(), '\0'))) {
        if offset == units.start {
            start = Some(index);
        }
        if offset == units.end {
            return start.map(|from| from..index);
        }
        offset += c.len_utf16();
    }
    None
}

#[derive(Clone, Copy)]
pub struct Metrics {
    pub width: f64,
    pub height: f64,
    pub first: f64,
    pub last: f64,
    pub lines: u32,
    pub truncated: bool,
}

/// 同一不可变段落负责测量、绘制与命中。仅返回实际可见字素的原串字节范围，
/// 省略号、被裁部分与空白落点返回 None。bytes 含宿主持有资源的成本。
pub trait Paragraph {
    fn metrics(&self) -> Metrics;
    fn bytes(&self) -> usize;
    fn visible_cluster(&self, point: [f64; 2]) -> Option<Range<usize>>;
}

pub struct Measured<P> {
    paragraph: P,
    metrics: Metrics,
    leaf: Leaf,
}

impl<P> Measured<P> {
    pub fn paragraph(&self) -> &P {
        &self.paragraph
    }
    pub fn metrics(&self) -> Metrics {
        self.metrics
    }
    pub fn leaf(&self) -> Leaf {
        self.leaf
    }
}

#[derive(Clone)]
pub struct Ticket(Rc<()>);
pub struct Batch<'a> {
    pub sensitive_page: Option<u64>,
    pub input: &'a Input,
    pub tickets: Vec<Ticket>,
}
struct Slot<P> {
    origin: Origin,
    ticket: Ticket,
    input: Input,
    dependencies: Box<[Dependency]>,
    bytes: usize,
    result: Option<Measured<P>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Limit,
    Stale,
}

/// 每次核对当前页面、挂载、修订、权限及测量环境。回调不阻塞、不重入。
pub type Current<'a> = dyn Fn(Origin, &Input) -> bool + 'a;
pub struct Window<P> {
    slots: Vec<Slot<P>>,
    max_nodes: usize,
    max_bytes: usize,
}

impl<P: Paragraph> Window<P> {
    pub fn new(max_nodes: usize, max_bytes: usize) -> Self {
        Self {
            slots: Vec::new(),
            max_nodes,
            max_bytes,
        }
    }

    fn remaining(&self) -> usize {
        self.max_bytes - self.slots.iter().map(|slot| slot.bytes).sum::<usize>()
    }

    /// 同一节点先撤下旧结果，换宽后即便重新登记失败也不能回用。
    pub fn request(
        &mut self,
        origin: Origin,
        input: Input,
        dependencies: Box<[Dependency]>,
    ) -> Result<Ticket, Error> {
        self.slots
            .retain(|s| (s.origin.page, s.origin.node) != (origin.page, origin.node));
        let bytes = input
            .raw
            .len()
            .saturating_add(input.language.len())
            .saturating_add(size_of_val(&*input.inline))
            .saturating_add(size_of_val(&*dependencies));
        if self.slots.len() >= self.max_nodes || bytes > self.remaining() {
            return Err(Error::Limit);
        }
        if !input.valid() {
            return Err(Error::Invalid);
        }
        let ticket = Ticket(Rc::new(()));
        self.slots.push(Slot {
            origin,
            ticket: ticket.clone(),
            input,
            dependencies,
            bytes,
            result: None,
        });
        Ok(ticket)
    }

    /// 一次取出当前可测的等价组。敏感键只允许同页复用。
    pub fn batches(&self, current: &Current<'_>) -> Vec<Batch<'_>> {
        let mut groups: Vec<Batch<'_>> = Vec::new();
        for s in &self.slots {
            if s.result.is_some() || !current(s.origin, &s.input) {
                continue;
            }
            let page = s.input.sensitive.then_some(s.origin.page);
            if let Some(batch) = groups
                .iter_mut()
                .find(|b| b.sensitive_page == page && b.input == &s.input)
            {
                batch.tickets.push(s.ticket.clone());
            } else {
                groups.push(Batch {
                    sensitive_page: page,
                    input: &s.input,
                    tickets: vec![s.ticket.clone()],
                });
            }
        }
        groups
    }

    fn index(&self, ticket: &Ticket, current: &Current<'_>) -> Result<usize, Error> {
        self.slots
            .iter()
            .position(|s| Rc::ptr_eq(&s.ticket.0, &ticket.0) && current(s.origin, &s.input))
            .ok_or(Error::Stale)
    }

    pub fn accept(
        &mut self,
        ticket: &Ticket,
        paragraph: P,
        current: &Current<'_>,
    ) -> Result<(), Error> {
        let index = self.index(ticket, current)?;
        let remaining = self.remaining();
        let slot = &mut self.slots[index];
        if slot.result.is_some() {
            return Err(Error::Stale);
        }
        let bytes = paragraph.bytes();
        if bytes > remaining {
            return Err(Error::Limit);
        }
        let m = paragraph.metrics();
        let k = &slot.input;
        // 宿主测量期间，字体、可见范围或挂载可能已失效。
        if !current(slot.origin, k) {
            return Err(Error::Stale);
        }
        if m.width != k.width
            || !length(m.height)
            || m.height > k.height
            || (k.height_mode == Mode::Exact && m.height != k.height)
            || m.lines == 0
            || m.lines > k.lines
            || (m.lines == 1 && m.first != m.last)
            || !(0. <= m.first && m.first <= m.last && m.last <= m.height)
        {
            return Err(Error::Invalid);
        }
        let leaf = Leaf {
            environment: k.environment,
            intrinsic: [m.width, m.height],
            width: Axis {
                min: m.width,
                max: Some(m.width),
            },
            first: m.first,
            last: m.last,
        };
        slot.bytes += bytes;
        slot.result = Some(Measured {
            paragraph,
            metrics: m,
            leaf,
        });
        Ok(())
    }

    pub fn get(&self, ticket: &Ticket, current: &Current<'_>) -> Option<&Measured<P>> {
        self.measurement(ticket, current)
            .map(|(_, _, measured)| measured)
    }

    pub(crate) fn measurement(
        &self,
        ticket: &Ticket,
        current: &Current<'_>,
    ) -> Option<(Origin, &Input, &Measured<P>)> {
        let slot = &self.slots[self.index(ticket, current).ok()?];
        Some((slot.origin, &slot.input, slot.result.as_ref()?))
    }

    pub fn hit(&self, ticket: &Ticket, point: [f64; 2], current: &Current<'_>) -> bool {
        let Ok(index) = self.index(ticket, current) else {
            return false;
        };
        let s = &self.slots[index];
        let (Some(r), Some(link)) = (&s.result, &s.input.link) else {
            return false;
        };
        if !point.into_iter().all(length)
            || point[0] >= r.metrics.width
            || point[1] >= r.metrics.height
        {
            return false;
        }
        r.paragraph.visible_cluster(point).is_some_and(|span| {
            !span.is_empty()
                && link.start <= span.start
                && span.end <= link.end
                && s.input.raw.get(span).is_some()
                && current(s.origin, &s.input)
        })
    }

    pub fn remove(&mut self, ticket: &Ticket) {
        self.slots.retain(|s| !Rc::ptr_eq(&s.ticket.0, &ticket.0));
    }

    pub fn invalidate(&mut self, dependency: Dependency) -> Vec<Origin> {
        let mut affected = Vec::new();
        self.slots.retain(|s| {
            let remove = s.dependencies.contains(&dependency);
            if remove {
                affected.push(s.origin);
            }
            !remove
        });
        affected
    }
}

#[cfg(test)]
mod tests;
