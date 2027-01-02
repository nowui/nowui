//! 组件内部的前置色块、标题与说明、末端指示。坐标均相对父内容区。
use super::{
    ContentArea, Current, Frame, Label, Paragraph, PlacementError::*, Result, Ticket, Window,
    paragraph,
};

/// 同一字体、字重、字号、行高、密度及方向下，宿主按代表字面校准一次。
/// 这些条件变化时须同时更换测量环境和段落票。
#[derive(Clone, Copy)]
pub struct PairMetrics {
    pub environment: u64,
    /// 标题、说明各自的一行高度。
    pub line_heights: [f64; 2],
    /// 正常两行从标题行框顶算起的标题字面上沿、说明字面下沿，已含实际基线取整。
    pub ink: [f64; 2],
    /// 每侧内边距。
    pub inset: f64,
    /// 中栏与两侧的间距。
    pub gap: f64,
    /// 标题与说明、标题与附标的间距。
    pub spacing: f64,
}

/// 引用沿用本次挂载。附标给出已测宽高，末端指示给出正方形边长。
pub struct TextPair<'a> {
    pub reference: u32,
    pub leading: u32,
    pub title: Label<'a>,
    pub badge: Option<(u32, [f64; 2])>,
    pub description: Label<'a>,
    pub indicator: (u32, f64),
}

impl TextPair<'_> {
    /// 依次给出两段的 max_width。附标只扣标题的宽度，不改变说明起点。
    pub fn widths(&self, area: ContentArea, m: &PairMetrics) -> Result<[f64; 2]> {
        area.check()?;
        if area.environment != m.environment {
            return Err(Stale(self.reference));
        }
        let (arrow, side) = self.indicator;
        let sites = [
            self.reference,
            self.leading,
            self.title.reference,
            self.description.reference,
            arrow,
        ];
        for (i, &site) in sites.iter().enumerate() {
            if site == 0 || sites[..i].contains(&site) {
                return Err(Invalid(site));
            }
        }
        let [first, second] = m.line_heights;
        let [top, bottom] = m.ink;
        let normal = first + m.spacing + second;
        if ![m.inset, m.gap, m.spacing, normal]
            .into_iter()
            .all(|n| n.is_finite() && n >= 0.)
            || !(0. <= top && top < first && first + m.spacing < bottom && bottom <= normal)
        {
            return Err(Invalid(self.reference));
        }
        if !side.is_finite() || side <= 0. {
            return Err(Invalid(arrow));
        }
        let reserve = if let Some((badge, [w, h])) = self.badge {
            if badge == 0
                || sites.contains(&badge)
                || !(w.is_finite() && w > 0. && h > 0. && h <= first)
            {
                return Err(Invalid(badge));
            }
            w + m.spacing
        } else {
            0.
        };
        let start = m.inset + (bottom - top) + m.gap;
        let end = area.size[0] - m.inset - side - m.gap;
        let width = end - start;
        if width <= reserve {
            let required = start + reserve + m.gap + side + m.inset;
            if !required.is_finite() {
                return Err(Invalid(self.reference));
            }
            return Err(Insufficient {
                reference: self.title.reference,
                axis: 0,
                available: area.size[0],
                required,
            });
        }
        Ok([width - reserve, width])
    }

    /// 先按 widths 取得同窗两段的原票，段落高度含本次行框。
    /// current 按本行绑定逐项核对。返回整行、前置、标题、可选附标、说明及指示。
    pub fn place<P: Paragraph>(
        &self,
        area: ContentArea,
        m: &PairMetrics,
        window: &Window<P>,
        [title, description]: [&Ticket; 2],
        current: &Current<'_>,
    ) -> Result<Vec<Frame>> {
        let [title_width, body_width] = self.widths(area, m)?;
        let (first, title) = paragraph(&self.title, area, title_width, window, title, current)?;
        let (second, description) = paragraph(
            &self.description,
            area,
            body_width,
            window,
            description,
            current,
        )?;
        if first.page != second.page {
            return Err(Stale(self.description.reference));
        }
        // 前置始终沿用代表字面。长文只移动后续内容和整行中心。
        let [top, bottom] = m.ink;
        let side = bottom - top;
        let left = m.inset + side + m.gap;
        let (arrow, size) = self.indicator;
        let description_y = title.height + m.spacing;
        let height = description_y + description.height;
        if title.height < m.line_heights[0] {
            return Err(Invalid(self.title.reference));
        }
        if description.height < m.line_heights[1] {
            return Err(Invalid(self.description.reference));
        }
        if !height.is_finite() {
            return Err(Invalid(self.reference));
        }
        let [width, available] = area.size;
        let row = height.max(size);
        if row > available {
            return Err(Insufficient {
                reference: self.reference,
                axis: 1,
                available,
                required: row,
            });
        }
        let y = (row - height) / 2.;
        let mut frames = Vec::with_capacity(5 + usize::from(self.badge.is_some()));
        let mut push = |reference, origin, size| {
            frames.push(Frame {
                reference,
                origin,
                size,
            })
        };
        push(self.reference, [0., 0.], [width, row]);
        push(self.leading, [m.inset, y + top], [side; 2]);
        push(self.title.reference, [left, y], [title.width, title.height]);
        if let Some((badge, [w, h])) = self.badge {
            push(
                badge,
                [
                    left + title.width + m.spacing,
                    y + (m.line_heights[0] - h) / 2.,
                ],
                [w, h],
            );
        }
        push(
            self.description.reference,
            [left, y + description_y],
            [description.width, description.height],
        );
        push(
            arrow,
            [width - m.inset - size, (row - size) / 2.],
            [size; 2],
        );
        area.mirror_rtl(&mut frames);
        Ok(frames)
    }
}

#[cfg(test)]
mod tests;
