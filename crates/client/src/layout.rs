//! 父容器给出可用逻辑尺寸，叶子测量给出最小可读尺寸。两者使用同一单位。
use std::ops::Range;

mod measure;
mod place;
pub use measure::{
    Axis, Baseline, Basis, Leaf, Line, MeasureError, Problem, Track, align, allocate,
};
pub use place::{ContentArea, Frame, PairMetrics, PlacementError, TextPair, place, place_stack};

/// 阅读顺序固定。视觉方向只在放置时处理。
pub fn field_slots() -> impl Iterator<Item = &'static str> {
    include_str!("../../../packages/ui/field-slots.txt").lines()
}

#[derive(Debug, PartialEq, Eq)]
pub enum Constraint {
    Unbounded,
    Insufficient { available: u32, required: u32 },
    InvalidGrid,
    InvalidPixels,
}

/// occupied 已含本轴内边距、间距和固定占用。只返回可分配的上限。
pub fn remaining(available: Option<u32>, occupied: u32) -> Result<u32, Constraint> {
    let available = available.ok_or(Constraint::Unbounded)?;
    available
        .checked_sub(occupied)
        .ok_or(Constraint::Insufficient {
            available,
            required: occupied,
        })
}

/// 等宽轨道。列数由当前容器决定，不能用整个窗口宽度替代。
#[derive(Debug)]
pub struct Grid {
    width: u32,
    gap: u32,
    columns: u32,
}

impl Grid {
    /// 单列仍不够时返回原约束，由调用方按允许的换行或上下排模式重新测量。
    pub fn fit(width: u32, minimum: u32, gap: u32, limit: u32) -> Result<Self, Constraint> {
        if minimum == 0 || limit == 0 {
            return Err(Constraint::InvalidGrid);
        }
        if width < minimum {
            return Err(Constraint::Insufficient {
                available: width,
                required: minimum,
            });
        }
        let count = (u64::from(width) + u64::from(gap)) / (u64::from(minimum) + u64::from(gap));
        Ok(Self {
            width,
            gap,
            columns: count.min(u64::from(limit)) as u32,
        })
    }

    pub fn columns(&self) -> u32 {
        self.columns
    }

    /// 返回实际使用的插槽和逻辑行列。省略可选插槽时不留空位。
    pub fn fields(
        &self,
        present: impl Fn(&str) -> bool,
    ) -> impl Iterator<Item = (&'static str, u32, u32)> {
        let columns = self.columns;
        field_slots()
            .filter(move |name| present(name))
            .enumerate()
            .map(move |(index, name)| {
                let index = index as u32;
                (name, index / columns, index % columns)
            })
    }

    /// 每列的左右绝对边界分别量化。left 是父内容区左边界，scale 是每逻辑单位的像素数。
    pub fn pixels(
        &self,
        column: u32,
        rtl: bool,
        left: f64,
        scale: f64,
    ) -> Result<Range<i32>, Constraint> {
        if column >= self.columns {
            return Err(Constraint::InvalidGrid);
        }
        if !scale.is_finite() || scale <= 0.0 || !left.is_finite() {
            return Err(Constraint::InvalidPixels);
        }
        let index = if rtl {
            self.columns - 1 - column
        } else {
            column
        };
        let gap = f64::from(self.gap);
        let count = f64::from(self.columns);
        // 保留绝对边界的分子到缩放之后，避免三等分的中间误差把半像素向下舍入。
        let edge = |i: u32, inset: f64| {
            let offset = (f64::from(self.width) + gap) * f64::from(i);
            (((left - inset) * count + offset) * scale / count).round()
        };
        let start = edge(index, 0.0);
        let end = edge(index + 1, gap);
        if start < f64::from(i32::MIN) || end > f64::from(i32::MAX) || start >= end {
            return Err(Constraint::InvalidPixels);
        }
        Ok(start as i32..end as i32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn available_space_and_readable_minimum_determine_columns() {
        assert_eq!(remaining(Some(600), 48 + 16), Ok(536));
        assert_eq!(remaining(None, 0), Err(Constraint::Unbounded));
        assert!(remaining(Some(48), 64).is_err());
        assert!(Grid::fit(279, 280, 16, 3).is_err());
        for (width, min, expected) in [(871, 280, 2), (872, 280, 3), (872, 300, 2)] {
            assert_eq!(Grid::fit(width, min, 16, 3).unwrap().columns(), expected);
        }
    }

    #[test]
    fn adjacent_columns_share_the_same_rounded_boundary() {
        let grid = Grid::fit(100, 1, 0, 3).unwrap();
        for (i, range) in [0..33, 33..67, 67..100].into_iter().enumerate() {
            assert_eq!(grid.pixels(i as u32, false, 0., 1.).unwrap(), range);
            assert_eq!(grid.pixels(2 - i as u32, true, 0., 1.).unwrap(), range);
        }
        assert!(grid.pixels(0, false, 0., 0.01).is_err());
        let grid = Grid::fit(873, 280, 16, 3).unwrap();
        assert_eq!(grid.pixels(1, false, 240., 1.5).unwrap(), 805..1225);
    }

    #[test]
    fn reflow_keeps_reading_order_and_skips_absent_slots() {
        let narrow = Grid::fit(280, 280, 16, 3).unwrap();
        let wide = Grid::fit(872, 280, 16, 3).unwrap();
        let names = narrow.fields(|_| true).map(|(name, _, col)| {
            assert_eq!(col, 0);
            name
        });
        assert!(names.eq(wide.fields(|_| true).map(|(name, _, _)| name)));
        assert_eq!(wide.fields(|s| s != "help").last(), Some(("error", 1, 0)));
    }
}
