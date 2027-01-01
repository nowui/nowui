use super::{BTreeMap, Error, Range, Row, View};

/// 叶子存逻辑行高，内部节点存子树总高度。稳定滚动只走边界两条路径。
pub(super) struct Order {
    pub rows: Vec<Row>,
    positions: BTreeMap<u64, usize>,
    base: usize,
    tree: Vec<f64>,
}

impl Order {
    pub fn new(rows: &[(Row, f64)]) -> Result<Self, Error> {
        let base = rows.len().checked_next_power_of_two().ok_or(Error::Limit)?;
        let mut order = Self {
            rows: Vec::with_capacity(rows.len()),
            positions: BTreeMap::new(),
            base,
            tree: vec![0.; base * 2],
        };
        for (i, &(row, h)) in rows.iter().enumerate() {
            if !h.is_finite() || h <= 0. || row.instance == 0 || row.kind == 0 || row.revision == 0
            {
                return Err(Error::Invalid);
            }
            if order.positions.insert(row.key, i).is_some() {
                return Err(Error::Duplicate(row.key));
            }
            order.rows.push(row);
            order.tree[base + i] = h;
        }
        for i in (1..base).rev() {
            order.tree[i] = order.tree[2 * i] + order.tree[2 * i + 1];
        }
        if !order.total().is_finite() {
            return Err(Error::Invalid);
        }
        Ok(order)
    }
    pub fn total(&self) -> f64 {
        self.tree[1]
    }
    pub fn index(&self, row: Row) -> Option<usize> {
        self.positions
            .get(&row.key)
            .copied()
            .filter(|&i| self.rows[i] == row)
    }

    /// 交换后 changes 保留旧值，整批无法展示时原路恢复。
    pub fn exchange(&mut self, changes: &mut BTreeMap<u64, f64>) {
        for (key, height) in changes {
            let mut i = self.base + self.positions[key];
            std::mem::swap(&mut self.tree[i], height);
            while i > 1 {
                i /= 2;
                self.tree[i] = self.tree[i * 2] + self.tree[i * 2 + 1];
            }
        }
    }

    fn locate(&self, y: f64) -> (usize, f64) {
        if y >= self.total() {
            return (self.rows.len(), 0.);
        }
        let mut i = 1;
        let mut local = y;
        while i < self.base {
            i *= 2;
            if local >= self.tree[i] {
                local -= self.tree[i];
                i += 1;
            }
        }
        (i - self.base, local)
    }
    fn top(&self, index: usize) -> f64 {
        let mut i = self.base + index;
        let mut sum = 0.;
        while i > 1 {
            if i % 2 == 1 {
                sum += self.tree[i - 1];
            }
            i /= 2;
        }
        sum
    }
    pub fn bounds(&self, index: usize) -> Option<(f64, f64)> {
        self.rows.get(index)?;
        Some((self.top(index), self.tree[self.base + index]))
    }
    fn offset(&self, view: View) -> Result<f64, Error> {
        if !view.offset.is_finite()
            || !view.height.is_finite()
            || view.height <= 0.
            || !self.total().is_finite()
        {
            return Err(Error::Invalid);
        }
        Ok(view.offset.clamp(0., (self.total() - view.height).max(0.)))
    }
    pub fn visible(&self, view: View) -> Result<(f64, Range<usize>), Error> {
        let y = self.offset(view)?;
        let (start, _) = self.locate(y);
        let (end, inside) = self.locate(y + view.height);
        let exclusive = end + usize::from(inside > 0.);
        if exclusive > self.rows.len() || (!self.rows.is_empty() && start >= exclusive) {
            return Err(Error::Invalid);
        }
        Ok((y, start..exclusive))
    }
    pub fn anchor(&self, now: View) -> Result<Option<(Row, f64)>, Error> {
        let (i, local) = self.locate(self.offset(now)?);
        Ok(self.rows.get(i).map(|&row| (row, local)))
    }
    pub fn restore(&self, anchor: Option<(Row, f64)>, now: View) -> View {
        if let Some((old, local)) = anchor
            && let Some(&i) = self.positions.get(&old.key)
            && self.rows[i].instance == old.instance
        {
            return View {
                offset: self.top(i) + local.min(self.tree[self.base + i]),
                ..now
            };
        }
        // 原逻辑项已消失，保留绝对偏移并在新范围内裁定。
        now
    }
}
