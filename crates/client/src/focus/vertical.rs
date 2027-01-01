use super::Error;

/// 同一窗口中的逻辑坐标。仅接触边界不算遮挡。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

#[derive(Clone, Copy)]
pub struct Scroll {
    pub owner: u64,
    pub mount: u64,
    /// 当前容器自身的裁剪框，随外层滚动，不能提前裁到屏幕范围。
    pub viewport: Rect,
    pub offset: f64,
    pub max_offset: f64,
}

pub struct View<'a> {
    pub target: Rect,
    /// 最终可见框，已消费的安全区和键盘不再另扣高度。
    pub visible: Rect,
    /// 固定在窗口坐标系内的实际遮挡，可相互重叠。
    pub covers: &'a [Rect],
    /// 从最近容器到最外容器。
    pub scrolls: &'a [Scroll],
}

#[derive(Debug, PartialEq)]
pub struct Move {
    pub owner: u64,
    pub mount: u64,
    pub offset: f64,
}

impl Rect {
    fn valid(self) -> bool {
        [self.left, self.right, self.top, self.bottom]
            .into_iter()
            .all(f64::is_finite)
            && self.left < self.right
            && self.top < self.bottom
    }

    /// 累计滚动 s 后本项的上下边界同时减 s。
    fn clip(self, frame: Self, lo: f64, hi: f64) -> Result<(f64, f64), Error> {
        let lo = lo.max(self.bottom - frame.bottom);
        let hi = hi.min(self.top - frame.top);
        if self.left < frame.left || self.right > frame.right || lo > hi {
            return Err(Error::Obstructed);
        }
        Ok((lo, hi))
    }
}

impl View<'_> {
    pub(super) fn place(self) -> Result<Vec<Move>, Error> {
        if self.scrolls.len() > 32 || self.covers.len() > 32 {
            return Err(Error::Limit);
        }
        let target = self.target;
        if !target.valid() || !self.visible.valid() || self.covers.iter().any(|r| !r.valid()) {
            return Err(Error::Invalid);
        }
        let mut previous = Vec::with_capacity(self.scrolls.len());
        let (mut lo, mut hi) = (0., 0.);
        for (i, s) in self.scrolls.iter().enumerate() {
            if s.owner == 0
                || s.mount == 0
                || !s.viewport.valid()
                || !s.max_offset.is_finite()
                || !(0.0..=s.max_offset).contains(&s.offset)
                || self.scrolls[..i].iter().any(|p| p.owner == s.owner)
            {
                return Err(Error::Invalid);
            }
            previous.push((lo, hi));
            (lo, hi) = target.clip(s.viewport, lo - s.offset, hi + (s.max_offset - s.offset))?;
            if !lo.is_finite() || !hi.is_finite() {
                return Err(Error::Invalid);
            }
        }
        let (lo, hi) = target.clip(self.visible, lo, hi)?;
        // 只排除目标与遮挡实际相交的开区间。最近解只会在零、边界或遮挡端点。
        let blocked: Vec<_> = self
            .covers
            .iter()
            .filter(|c| target.left < c.right && c.left < target.right)
            .map(|c| (target.top - c.bottom, target.bottom - c.top))
            .collect();
        // 两边同样近时，优先不动外层。每层只承担内层无法完成的部分。
        let split = |mut total: f64| {
            previous.iter().rev().map(move |&(low, high)| {
                let inner = total.clamp(low, high);
                let delta = total - inner;
                total = inner;
                delta
            })
        };
        let total = std::iter::once(0f64.clamp(lo, hi))
            .chain(blocked.iter().flat_map(|&(a, b)| [a, b]))
            .filter(|&s| lo <= s && s <= hi && !blocked.iter().any(|&(a, b)| a < s && s < b))
            .min_by(|&a, &b| {
                a.abs().total_cmp(&b.abs()).then_with(|| {
                    split(a)
                        .zip(split(b))
                        .map(|(x, y)| x.abs().total_cmp(&y.abs()))
                        .find(|c| !c.is_eq())
                        .unwrap_or_else(|| a.total_cmp(&b))
                })
            })
            .ok_or(Error::Obstructed)?;
        let mut moves = Vec::new();
        for (s, delta) in self.scrolls.iter().rev().zip(split(total)) {
            let offset = (s.offset + delta).clamp(0., s.max_offset);
            if delta != 0. && offset == s.offset {
                return Err(Error::Invalid);
            }
            if offset != s.offset {
                moves.push(Move {
                    owner: s.owner,
                    mount: s.mount,
                    offset,
                });
            }
        }
        moves.reverse();
        Ok(moves)
    }
}
