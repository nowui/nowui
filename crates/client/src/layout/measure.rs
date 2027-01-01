//! 主轴分配与同排基线都使用逻辑单位。物理像素量化由最终放置方完成。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Axis {
    pub min: f64,
    /// None 表示本轴没有上界。零是有效的硬上界。
    pub max: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    Invalid,
    Disjoint,
    Unbounded,
    Outside,
    Baseline,
    Stale,
}

#[derive(Debug, PartialEq)]
pub enum MeasureError {
    Container,
    Item { index: usize, problem: Problem },
    Insufficient { available: f64, required: f64 },
}

fn length(n: f64) -> bool {
    n.is_finite() && n >= 0.
}

impl Axis {
    fn valid(self) -> bool {
        length(self.min) && self.max.is_none_or(|v| v.is_finite() && v >= self.min)
    }

    fn contains(self, value: f64) -> bool {
        value.is_finite() && self.min <= value && self.max.is_none_or(|v| value <= v)
    }

    pub fn intersect(self, child: Self) -> Result<Self, Problem> {
        if !self.valid() || !child.valid() {
            return Err(Problem::Invalid);
        }
        let min = self.min.max(child.min);
        let max = match (self.max, child.max) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        if max.is_some_and(|v| v < min) {
            return Err(Problem::Disjoint);
        }
        Ok(Self { min, max })
    }
}

#[derive(Debug, Clone, Copy)]
pub enum Basis {
    /// 已按约束测得的内容尺寸。超过硬上限时交还原项重新测量。
    Intrinsic(f64),
    Expanded(u32),
}

#[derive(Debug, Clone, Copy)]
pub struct Track {
    pub parent: Axis,
    pub child: Axis,
    pub basis: Basis,
}

/// occupied 只计一次固定占用、间隔与内边距，不含 tracks 中的内容。
/// 达到所有上限后多余空间留给父级。不替调用方选择换行或滚动。
pub fn allocate(
    available: Option<f64>,
    occupied: f64,
    tracks: &[Track],
) -> Result<Vec<f64>, MeasureError> {
    if !length(occupied) || available.is_some_and(|v| !length(v)) {
        return Err(MeasureError::Container);
    }
    let mut sizes = Vec::with_capacity(tracks.len());
    let mut required = occupied;
    let mut flexible = Vec::new();
    let mut weight = 0u64;
    for (index, t) in tracks.iter().enumerate() {
        let error = |problem| MeasureError::Item { index, problem };
        let axis = t.parent.intersect(t.child).map_err(error)?;
        let size = match t.basis {
            Basis::Intrinsic(n) => {
                if !length(n) {
                    return Err(error(Problem::Invalid));
                }
                let size = n.max(axis.min);
                if !axis.contains(size) {
                    return Err(error(Problem::Outside));
                }
                size
            }
            Basis::Expanded(w) => {
                if w == 0 {
                    return Err(error(Problem::Invalid));
                }
                if available.is_none() {
                    return Err(error(Problem::Unbounded));
                }
                let cap = axis.max.unwrap_or(f64::INFINITY);
                let level = (cap - axis.min) / f64::from(w);
                flexible.push((level, index, w, cap));
                weight = weight
                    .checked_add(u64::from(w))
                    .ok_or(MeasureError::Container)?;
                axis.min
            }
        };
        required += size;
        if !required.is_finite() {
            return Err(error(Problem::Invalid));
        }
        sizes.push(size);
    }
    let Some(total) = available else {
        return Ok(sizes);
    };
    if required > total {
        return Err(MeasureError::Insufficient {
            available: total,
            required,
        });
    }
    // 每单位权重最早触顶的项先取。扣掉实际分到的空间和权重后再分下一项。
    flexible.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut rest = total - required;
    for (_, index, w, cap) in flexible {
        let part = (rest * (f64::from(w) / weight as f64)).min(cap - sizes[index]);
        sizes[index] = (sizes[index] + part).min(cap);
        rest -= part;
        weight -= u64::from(w);
    }
    Ok(sizes)
}

#[derive(Debug, Clone, Copy)]
pub struct Leaf {
    pub environment: u64,
    pub intrinsic: [f64; 2],
    /// 这次测量可接受的外框宽度。依赖精确宽度时两端取同一值。
    pub width: Axis,
    pub first: f64,
    pub last: f64,
}

#[derive(Debug, Clone, Copy)]
pub enum Baseline {
    First,
    Last,
}

#[derive(Debug, PartialEq)]
pub struct Line {
    pub environment: u64,
    pub baseline: f64,
    pub height: f64,
    pub offsets: Vec<f64>,
}

/// 按实测高度和基线对齐。环境由宿主按本次测量条件给出，变化后整排重算。
pub fn align(
    environment: u64,
    widths: &[f64],
    leaves: &[Leaf],
    mode: Baseline,
) -> Result<Line, MeasureError> {
    if environment == 0 || widths.len() != leaves.len() || leaves.is_empty() {
        return Err(MeasureError::Container);
    }
    let mut above = 0f64;
    let mut below = 0f64;
    let mut offsets = Vec::with_capacity(leaves.len());
    for (index, (&width, l)) in widths.iter().zip(leaves).enumerate() {
        let error = |problem| MeasureError::Item { index, problem };
        if l.environment != environment {
            return Err(error(Problem::Stale));
        }
        if !l.width.valid() || !l.intrinsic.into_iter().all(length) {
            return Err(error(Problem::Invalid));
        }
        if !l.width.contains(width) {
            return Err(error(Problem::Outside));
        }
        let height = l.intrinsic[1];
        if !(0. <= l.first && l.first <= l.last && l.last <= height) {
            return Err(error(Problem::Baseline));
        }
        let base = match mode {
            Baseline::First => l.first,
            Baseline::Last => l.last,
        };
        above = above.max(base);
        below = below.max(height - base);
        offsets.push(base);
    }
    let height = above + below;
    if !height.is_finite() {
        return Err(MeasureError::Container);
    }
    for y in &mut offsets {
        *y = above - *y;
    }
    Ok(Line {
        environment,
        baseline: above,
        height,
        offsets,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FREE: Axis = Axis { min: 0., max: None };

    fn range(min: f64, max: f64) -> Axis {
        Axis {
            min,
            max: Some(max),
        }
    }

    fn item(index: usize, problem: Problem) -> MeasureError {
        MeasureError::Item { index, problem }
    }

    #[test]
    fn closed_limits_and_original_index() {
        assert_eq!(FREE.intersect(range(0., 0.)), Ok(range(0., 0.)));
        assert_eq!(range(1., 3.).intersect(range(3., 5.)), Ok(range(3., 3.)));
        for bad in [
            range(-1., 0.),
            range(2., 1.),
            range(0., f64::INFINITY),
            range(f64::NAN, 1.),
        ] {
            assert_eq!(bad.intersect(FREE), Err(Problem::Invalid));
        }
        let t = Track {
            parent: range(1., 3.),
            child: FREE,
            basis: Basis::Intrinsic(0.),
        };
        assert_eq!(allocate(None, 2., &[t]), Ok(vec![1.]));
        for (other, problem) in [
            (
                Track {
                    child: range(4., 5.),
                    ..t
                },
                Problem::Disjoint,
            ),
            (
                Track {
                    basis: Basis::Expanded(0),
                    ..t
                },
                Problem::Invalid,
            ),
            (
                Track {
                    basis: Basis::Expanded(1),
                    ..t
                },
                Problem::Unbounded,
            ),
            (
                Track {
                    basis: Basis::Intrinsic(4.),
                    ..t
                },
                Problem::Outside,
            ),
        ] {
            assert_eq!(allocate(None, 0., &[t, other]), Err(item(1, problem)));
        }
    }

    #[test]
    fn redistribute_in_cap_order_and_return_in_input_order() {
        let track = |max, w| Track {
            parent: range(1., max),
            child: FREE,
            basis: Basis::Expanded(w),
        };
        let tracks = [track(10., 1), track(2., 2), track(4., 1)];
        let run = |n| allocate(Some(n), 2., &tracks);
        assert_eq!(
            run(4.),
            Err(MeasureError::Insufficient {
                available: 4.,
                required: 5.
            })
        );
        assert_eq!(run(6.), Ok(vec![1.25, 1.5, 1.25]));
        assert_eq!(run(9.), Ok(vec![2.5, 2., 2.5]));
        assert_eq!(run(13.), Ok(vec![5., 2., 4.]));
        assert_eq!(run(21.), Ok(vec![10., 2., 4.]));
    }

    #[test]
    fn require_current_measurements_and_align_both_baselines() {
        let a = Leaf {
            environment: 2,
            intrinsic: [5., 8.],
            width: range(5., 5.),
            first: 3.,
            last: 7.,
        };
        let b = Leaf {
            first: 4.,
            last: 4.,
            ..a
        };
        let run = |leaf, mode| align(2, &[5., 5.], &[a, leaf], mode);
        let first = run(b, Baseline::First).unwrap();
        assert_eq!((first.height, first.offsets), (9., vec![1., 0.]));
        let last = run(b, Baseline::Last).unwrap();
        assert_eq!((last.height, last.offsets), (11., vec![0., 3.]));
        for (bad, problem) in [
            (
                Leaf {
                    environment: 1,
                    ..b
                },
                Problem::Stale,
            ),
            (
                Leaf {
                    width: range(4.9, 4.9),
                    ..b
                },
                Problem::Outside,
            ),
            (Leaf { last: 3., ..b }, Problem::Baseline),
            (Leaf { last: 9., ..b }, Problem::Baseline),
            (
                Leaf {
                    first: f64::NAN,
                    ..b
                },
                Problem::Baseline,
            ),
        ] {
            assert_eq!(run(bad, Baseline::First), Err(item(1, problem)));
        }
    }
}
