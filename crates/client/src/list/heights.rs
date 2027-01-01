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

    // 行号和滚动位置都从根向下累加同一绝对行顶，避免反向求和或逐层相减改变边界。
    fn descend(&self, right: impl Fn(usize, f64) -> bool) -> (usize, Range<f64>) {
        let (mut node, mut width) = (1, self.base);
        let mut first = 0;
        let mut span = 0.0..self.total();
        while width > 1 {
            width /= 2;
            node *= 2;
            let middle = first + width;
            if middle >= self.rows.len() {
                continue;
            }
            let boundary = span.start + self.tree[node];
            if right(middle, boundary) {
                first = middle;
                span.start = boundary;
                node += 1;
            } else {
                span.end = boundary;
            }
        }
        (first, span)
    }
    fn locate(&self, y: f64) -> (usize, f64) {
        if y >= self.total() {
            return (self.rows.len(), 0.);
        }
        let (index, span) = self.descend(|_, boundary| y >= boundary);
        (index, y - span.start)
    }
    fn span(&self, index: usize) -> Range<f64> {
        self.descend(|middle, _| index >= middle).1
    }
    pub fn bounds(&self, index: usize) -> Option<(f64, f64)> {
        self.rows.get(index)?;
        let span = self.span(index);
        Some((span.start, span.end - span.start))
    }
    fn offset(&self, view: View) -> Result<f64, Error> {
        if !view.offset.is_finite()
            || !view.height.is_finite()
            || view.height <= 0.
            || !self.total().is_finite()
        {
            return Err(Error::Invalid);
        }
        let y = view.offset.max(0.);
        // 直接对比从行顶到末端的余量，避免末行反算偏移时退回上一行。
        if view.height > self.total() - y {
            Ok((self.total() - view.height).max(0.))
        } else {
            Ok(y)
        }
    }
    pub fn visible(&self, view: View) -> Result<(f64, Range<usize>), Error> {
        let y = self.offset(view)?;
        if self.rows.is_empty() {
            return Ok((y, 0..0));
        }
        let (start, _) = self.locate(y);
        // 与 bounds 使用相同的高度差。恰好抵达分界时，下一行仍在视口外。
        let (last, _) = self.descend(|_, boundary| view.height > boundary - y);
        if start > last {
            return Err(Error::Invalid);
        }
        Ok((y, start..last + 1))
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
            // 以投影的行尾裁切锚点，避免用行顶加叶子高度重算时落到边界另一侧。
            let span = self.span(i);
            return View {
                offset: (span.start + local).min(span.end),
                ..now
            };
        }
        // 原逻辑项已消失，保留绝对偏移并在新范围内裁定。
        now
    }
}
