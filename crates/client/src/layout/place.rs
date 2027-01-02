//! 静态布局。先从叶子向上收集固有尺寸，再从内容区向下分配外框。
//! 每个逻辑节点都有一份位置，重复正文和弹性包装也不折叠。
use super::{Axis, Basis, Leaf, MeasureError, Track, allocate};
use crate::native::{Container, Label, Layout, MAX, View};
use crate::text::{Current, Metrics, Origin, Paragraph, Ticket, Window};

mod pair;
pub use pair::{PairMetrics, TextPair};

#[derive(Clone, Copy)]
pub struct ContentArea {
    /// 宿主已扣除安全区与固定占用的可用逻辑尺寸。
    pub size: [f64; 2],
    pub environment: u64,
    pub rtl: bool,
}

#[derive(Debug, PartialEq)]
pub struct Frame {
    pub reference: u32,
    pub origin: [f64; 2],
    pub size: [f64; 2],
}

#[derive(Debug, PartialEq)]
pub enum PlacementError {
    Invalid(u32),
    Stale(u32),
    /// 旧段落不接受该逻辑宽度。重测后重新布局，不能先按像素取整。
    Remeasure {
        reference: u32,
        width: f64,
    },
    Insufficient {
        reference: u32,
        axis: usize,
        available: f64,
        required: f64,
    },
}

type Result<T> = std::result::Result<T, PlacementError>;
const FREE: Axis = Axis { min: 0., max: None };

impl ContentArea {
    fn check(self) -> Result<()> {
        if self.environment == 0 || !self.size.into_iter().all(|v| v.is_finite() && v >= 0.) {
            return Err(PlacementError::Invalid(0));
        }
        Ok(())
    }

    fn mirror_rtl(self, frames: &mut [Frame]) {
        if self.rtl {
            for f in frames {
                f.origin[0] = self.size[0] - (f.origin[0] + f.size[0]);
            }
        }
    }
}

enum Kind {
    Text(Axis),
    Row,
    Column,
    Expanded,
}
struct Measured {
    reference: u32,
    kind: Kind,
    size: [f64; 2],
    first: f64,
    children: Vec<Measured>,
}

fn row_size(children: &[Measured]) -> ([f64; 2], f64) {
    let mut width = 0.;
    let mut above = 0_f64;
    let mut below = 0_f64;
    for child in children {
        width += child.size[0];
        above = above.max(child.first);
        below = below.max(child.size[1] - child.first);
    }
    ([width, above + below], above)
}

impl Measured {
    fn text(
        label: &Label<'_>,
        env: u64,
        lookup: &impl Fn(&Label<'_>) -> Option<Leaf>,
    ) -> Result<Self> {
        use PlacementError::*;
        let reference = label.reference;
        let leaf = lookup(label).ok_or(Stale(reference))?;
        if leaf.environment != env {
            return Err(Stale(reference));
        }
        if !leaf.intrinsic.into_iter().all(|n| n.is_finite() && n >= 0.)
            || !(0. <= leaf.first && leaf.first <= leaf.last && leaf.last <= leaf.intrinsic[1])
            || FREE.intersect(leaf.width).is_err()
        {
            return Err(Invalid(reference));
        }
        Ok(Self {
            reference,
            kind: Kind::Text(leaf.width),
            size: leaf.intrinsic,
            first: leaf.first,
            children: vec![],
        })
    }

    fn collect(
        node: &Layout<Label<'_>>,
        env: u64,
        lookup: &impl Fn(&Label<'_>) -> Option<Leaf>,
        depth: usize,
        remaining: &mut usize,
    ) -> Result<Self> {
        use PlacementError::*;
        let (kind, c) = match node {
            Layout::Row(c) => (Kind::Row, c),
            Layout::Column(c) => (Kind::Column, c),
            Layout::Wrap(c) => return Err(Invalid(c.reference)),
            Layout::Expanded(c) => (Kind::Expanded, c),
            Layout::Text(label) => return Self::text(label, env, lookup),
        };
        let reference = c.reference;
        if c.children.is_empty() || c.children.len() > *remaining || depth >= MAX.depth {
            return Err(Invalid(reference));
        }
        *remaining -= c.children.len();
        let children = c
            .children
            .iter()
            .map(|n| Self::collect(n, env, lookup, depth + 1, remaining))
            .collect::<Result<Vec<_>>>()?;
        let (size, first) = match kind {
            Kind::Row => row_size(&children),
            Kind::Column => {
                let mut width = 0_f64;
                let mut height = 0.;
                for child in &children {
                    width = width.max(child.size[0]);
                    height += child.size[1];
                }
                ([width, height], children[0].first)
            }
            Kind::Expanded
                if children.len() == 1 && !matches!(children[0].kind, Kind::Expanded) =>
            {
                (children[0].size, children[0].first)
            }
            _ => return Err(Invalid(reference)),
        };
        if !size.into_iter().all(f64::is_finite) {
            return Err(Invalid(reference));
        }
        Ok(Self {
            reference,
            kind,
            size,
            first,
            children,
        })
    }

    fn arrange(&self, origin: [f64; 2], size: [f64; 2], frames: &mut Vec<Frame>) -> Result<()> {
        use PlacementError::*;
        let reference = self.reference;
        frames.push(Frame {
            reference,
            origin,
            size,
        });
        let axis = match self.kind {
            Kind::Text(accepted) => {
                let width = size[0];
                if width < accepted.min || accepted.max.is_some_and(|v| width > v) {
                    return Err(Remeasure { reference, width });
                }
                if self.size[1] > size[1] {
                    return Err(Insufficient {
                        reference,
                        axis: 1,
                        available: size[1],
                        required: self.size[1],
                    });
                }
                return Ok(());
            }
            Kind::Expanded => return self.children[0].arrange(origin, size, frames),
            Kind::Row => 0,
            Kind::Column => 1,
        };
        if axis == 0 && self.size[1] > size[1] {
            return Err(Insufficient {
                reference,
                axis: 1,
                available: size[1],
                required: self.size[1],
            });
        }
        let tracks = self
            .children
            .iter()
            .map(|n| Track {
                parent: FREE,
                child: FREE,
                basis: if matches!(n.kind, Kind::Expanded) {
                    Basis::Expanded(1)
                } else {
                    Basis::Intrinsic(n.size[axis])
                },
            })
            .collect::<Vec<_>>();
        let sizes = allocate(Some(size[axis]), 0., &tracks).map_err(|e| match e {
            MeasureError::Insufficient {
                available,
                required,
            } => Insufficient {
                reference,
                axis,
                available,
                required,
            },
            _ => Invalid(reference),
        })?;
        let mut position = origin;
        for (child, main) in self.children.iter().zip(sizes) {
            let mut bounds = child.size;
            bounds[axis] = main;
            if axis == 0 {
                position[1] = origin[1] + (self.first - child.first);
            } else {
                bounds[0] = match child.kind {
                    Kind::Text(_) => bounds[0].min(size[0]),
                    _ => size[0],
                };
            }
            child.arrange(position, bounds, frames)?;
            position[axis] += main;
        }
        Ok(())
    }
}

fn place_line(line: &[Measured], top: f64, frames: &mut Vec<Frame>) -> Result<f64> {
    let ([_, height], first) = row_size(line);
    let mut left = 0.;
    for child in line {
        child.arrange([left, top + (first - child.first)], child.size, frames)?;
        left += child.size[0];
    }
    Ok(top + height)
}

fn wrap(
    root: &Container<Label<'_>>,
    area: ContentArea,
    lookup: &impl Fn(&Label<'_>) -> Option<Leaf>,
) -> Result<Vec<Frame>> {
    use PlacementError::*;
    let reference = root.reference;
    let [width, available] = area.size;
    let n = root.children.len();
    if n == 0 || n > MAX.nodes - 3 {
        return Err(Invalid(reference));
    }
    let mut frames = Vec::with_capacity(n + 1);
    frames.push(Frame {
        reference,
        origin: [0., 0.],
        size: area.size,
    });
    let mut line = Vec::new();
    let mut used = 0.;
    let mut top = 0.;
    for node in &root.children {
        let Layout::Text(label) = node else {
            return Err(Invalid(reference));
        };
        let child = Measured::text(label, area.environment, lookup)?;
        let w = child.size[0];
        // 先核整行能否容纳该项。放不下时不能压窄原测量，也不能先排出空行。
        if w > width {
            return Err(Remeasure {
                reference: child.reference,
                width,
            });
        }
        if used + w > width {
            top = place_line(&line, top, &mut frames)?;
            line.clear();
            used = 0.;
        }
        used += w;
        line.push(child);
    }
    let required = place_line(&line, top, &mut frames)?;
    if !required.is_finite() {
        return Err(Invalid(reference));
    }
    if required > available {
        return Err(Insufficient {
            reference,
            axis: 1,
            available,
            required,
        });
    }
    frames[0].size[1] = required;
    Ok(frames)
}

/// 传入同次打开的布局和同一窗口、同一修订下核实的叶子。一次只交付完整结果。
pub fn place(
    tree: &Layout<Label<'_>>,
    area: ContentArea,
    lookup: impl Fn(&Label<'_>) -> Option<Leaf>,
) -> Result<Vec<Frame>> {
    area.check()?;
    let mut frames = match tree {
        Layout::Wrap(root) => wrap(root, area, &lookup)?,
        Layout::Column(_) | Layout::Row(_) => {
            let mut remaining = MAX.nodes - 3;
            let root = Measured::collect(tree, area.environment, &lookup, 2, &mut remaining)?;
            let mut frames = Vec::with_capacity(MAX.nodes - 2 - remaining);
            let mut bounds = area.size;
            let grows_vertically = matches!(root.kind, Kind::Column)
                && root
                    .children
                    .iter()
                    .any(|n| matches!(n.kind, Kind::Expanded));
            if !grows_vertically {
                bounds[1] = bounds[1].min(root.size[1]);
            }
            root.arrange([0., 0.], bounds, &mut frames)?;
            frames
        }
        _ => return Err(PlacementError::Invalid(0)),
    };
    area.mirror_rtl(&mut frames);
    Ok(frames)
}

/// 采用同窗按原宽度排好的完整段落。更宽也可能改变行数。
fn paragraph<P: Paragraph>(
    label: &Label<'_>,
    area: ContentArea,
    width: f64,
    window: &Window<P>,
    ticket: &Ticket,
    current: &Current<'_>,
) -> Result<(Origin, Metrics)> {
    use PlacementError::*;
    let site = label.reference;
    let (origin, input, measured) = window.measurement(ticket, current).ok_or(Stale(site))?;
    if origin.node != u64::from(site)
        || input.raw.as_ref() != label.value
        || input.environment != area.environment
        || input.rtl != area.rtl
        || input.link.is_some()
        || !input.inline.is_empty()
    {
        return Err(Stale(site));
    }
    if input.max_width != width {
        return Err(Remeasure {
            reference: site,
            width,
        });
    }
    let metrics = measured.metrics();
    if metrics.truncated || metrics.width == 0. || metrics.height == 0. {
        return Err(Invalid(site));
    }
    Ok((origin, metrics))
}

/// 传入本次打开的页，依次返回根、固定装饰图和完整正文框。
/// 用正文引用作 Origin.node，按父可用宽度登记 max_width，以实际排字宽度测出完整高度。
/// current 核同一窗口、页面、挂载、修订和展示资格。宿主绘制前复核原段落、
/// 字形范围和原图资格，在正文框铺同主题不透明底面，只向读屏提供这份正文。
pub fn place_stack<P: Paragraph>(
    view: &View<'_>,
    area: ContentArea,
    window: &Window<P>,
    ticket: &Ticket,
    current: &Current<'_>,
) -> Result<[Frame; 3]> {
    use PlacementError::*;
    area.check()?;
    let View::Stack {
        reference,
        image,
        text,
    } = view
    else {
        return Err(Invalid(0));
    };
    let fixed = [image.width.value as f64, image.height.value as f64];
    for (axis, required) in fixed.into_iter().enumerate() {
        let available = area.size[axis];
        if required > available {
            return Err(Insufficient {
                reference: image.reference,
                axis,
                available,
                required,
            });
        }
    }
    let (_, metrics) = paragraph(text, area, area.size[0], window, ticket, current)?;
    let size = [metrics.width, metrics.height];
    if size[1] > area.size[1] {
        return Err(Insufficient {
            reference: text.reference,
            axis: 1,
            available: area.size[1],
            required: size[1],
        });
    }
    let frame = |reference, size| Frame {
        reference,
        origin: [0., 0.],
        size,
    };
    let mut frames = [
        frame(*reference, [fixed[0].max(size[0]), fixed[1].max(size[1])]),
        frame(image.reference, fixed),
        frame(text.reference, size),
    ];
    area.mirror_rtl(&mut frames);
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrap_breaks_only_on_overflow_and_aligns_each_line_before_mirroring() {
        let tree = Layout::Wrap(Container {
            reference: 3,
            children: (4..=7)
                .map(|reference| {
                    Layout::Text(Label {
                        reference,
                        value: "X",
                    })
                })
                .collect(),
        });
        let mut area = ContentArea {
            size: [10., 20.],
            environment: 1,
            rtl: false,
        };
        let measure = |label: &Label<'_>| {
            let (width, first) =
                [(4., 2.), (6., 4.), (3., 3.), (5., 1.)][label.reference as usize - 4];
            Some(Leaf {
                environment: 1,
                intrinsic: [width, 5.],
                width: FREE,
                first,
                last: first,
            })
        };
        let frames = place(&tree, area, measure).unwrap();
        assert_eq!(frames[0].size, [10., 14.]);
        assert_eq!(frames[1].origin, [0., 2.]);
        assert_eq!(frames[2].origin, [4., 0.]);
        assert_eq!(frames[3].origin, [0., 7.]);
        assert_eq!(frames[4].origin, [3., 9.]);
        area.rtl = true;
        for (left, right) in frames.iter().zip(place(&tree, area, measure).unwrap()) {
            assert_eq!(right.reference, left.reference);
            assert_eq!(
                right.origin,
                [10. - left.origin[0] - left.size[0], left.origin[1]]
            );
        }
        area.rtl = false;
        area.size[0] = 10_f64.next_down();
        assert_eq!(place(&tree, area, measure).unwrap()[2].origin, [0., 5.]);
        area.size[0] = 3.;
        assert_eq!(
            place(&tree, area, measure),
            Err(PlacementError::Remeasure {
                reference: 4,
                width: 3.,
            })
        );
        area.size = [10., 13.];
        assert_eq!(
            place(&tree, area, measure),
            Err(PlacementError::Insufficient {
                reference: 3,
                axis: 1,
                available: 13.,
                required: 14.,
            })
        );
    }

    #[test]
    fn only_the_expanded_width_changes_and_direction_keeps_source_order() {
        let label = |reference| {
            Layout::Text(Label {
                reference,
                value: "a",
            })
        };
        let root = Layout::Row(Container {
            reference: 3,
            children: vec![
                label(4),
                Layout::Expanded(Container {
                    reference: 5,
                    children: vec![label(6)],
                }),
            ],
        });
        let area = ContentArea {
            size: [12., 10.],
            environment: 1,
            rtl: true,
        };
        let measure = |label: &Label<'_>| {
            let w = if label.reference == 4 { 4. } else { 8. };
            let base = if label.reference == 4 { 3. } else { 2. };
            Some(Leaf {
                environment: 1,
                intrinsic: [w, 5.],
                width: Axis {
                    min: w,
                    max: Some(w),
                },
                first: base,
                last: base,
            })
        };
        let frames = place(&root, area, measure).unwrap();
        assert_eq!(frames[0].size, [12., 6.]);
        assert_eq!(frames[1].origin, [8., 0.]);
        assert_eq!(frames[3].origin, [0., 1.]);
        let wider = ContentArea {
            size: [12.25, 10.],
            ..area
        };
        assert_eq!(
            place(&root, wider, measure),
            Err(PlacementError::Remeasure {
                reference: 6,
                width: 8.25
            })
        );
        let next = ContentArea {
            environment: 2,
            ..area
        };
        assert_eq!(place(&root, next, measure), Err(PlacementError::Stale(4)));
    }
}
