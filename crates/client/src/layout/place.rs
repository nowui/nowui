//! 静态行列。先从叶子向上收集固有尺寸，再从内容区向下分配外框。
//! 每个逻辑节点都有一份位置，重复正文和弹性包装也不折叠。
use super::{Axis, Basis, Leaf, MeasureError, Track, allocate};
use crate::native::{Label, Layout, MAX};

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

impl Measured {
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
            Layout::Expanded(c) => (Kind::Expanded, c),
            Layout::Text(label) => {
                let reference = label.reference;
                let leaf = lookup(label).ok_or(Stale(reference))?;
                if leaf.environment != env {
                    return Err(Stale(reference));
                }
                if !leaf.intrinsic.into_iter().all(|n| n.is_finite() && n >= 0.)
                    || !(0. <= leaf.first
                        && leaf.first <= leaf.last
                        && leaf.last <= leaf.intrinsic[1])
                    || FREE.intersect(leaf.width).is_err()
                {
                    return Err(Invalid(reference));
                }
                return Ok(Self {
                    reference,
                    kind: Kind::Text(leaf.width),
                    size: leaf.intrinsic,
                    first: leaf.first,
                    children: vec![],
                });
            }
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
            Kind::Row => {
                let mut width = 0.;
                let mut above = 0_f64;
                let mut below = 0_f64;
                for child in &children {
                    width += child.size[0];
                    above = above.max(child.first);
                    below = below.max(child.size[1] - child.first);
                }
                ([width, above + below], above)
            }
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

/// 传入同次打开的布局和同一窗口、同一修订下核实的叶子。一次只交付完整结果。
pub fn place(
    tree: &Layout<Label<'_>>,
    area: ContentArea,
    lookup: impl Fn(&Label<'_>) -> Option<Leaf>,
) -> Result<Vec<Frame>> {
    if area.environment == 0
        || !area.size.into_iter().all(|v| v.is_finite() && v >= 0.)
        || !matches!(tree, Layout::Column(_) | Layout::Row(_))
    {
        return Err(PlacementError::Invalid(0));
    }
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
    if area.rtl {
        for f in &mut frames {
            f.origin[0] = area.size[0] - (f.origin[0] + f.size[0]);
        }
    }
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::Container;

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
