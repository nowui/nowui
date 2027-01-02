//! 保留原始嵌套和展开位置，实际剩余量由运行时按父轴约束判断。
use super::{Input, inside, literal};
use nowui_ir::{
    SourceSpan,
    client::{Layout, Text},
};

pub(super) fn valid_text(t: &Text, total_bytes: usize) -> bool {
    total_bytes <= 49_152
        && t.tag_span.end < t.value_span.start
        && t.value_span.end < t.span.end
        && literal(&t.span, &t.value_span, &t.value)
}

struct Budget {
    nodes: usize,
    bytes: usize,
}

impl Input {
    pub(super) fn valid_layout(&self, root: &Layout) -> bool {
        let page = &self.page.root;
        // 页身份和 Page 各占一个节点。
        let mut budget = Budget { nodes: 2, bytes: 0 };
        let mut end = page.tag_span.end;
        matches!(root, Layout::Row(_) | Layout::Column(_) | Layout::Wrap(_))
            && self.valid_node(root, &page.span, &mut end, 2, &mut budget)
    }

    fn valid_node(
        &self,
        node: &Layout,
        parent: &SourceSpan,
        end: &mut u32,
        depth: usize,
        budget: &mut Budget,
    ) -> bool {
        budget.nodes += 1;
        if depth > 16 || budget.nodes > 512 {
            return false;
        }
        let (span, tag, import) = match node {
            Layout::Text(t) => (&t.span, &t.tag_span, &t.import_span),
            Layout::Row(c) | Layout::Column(c) | Layout::Wrap(c) | Layout::Expanded(c) => {
                (&c.span, &c.tag_span, &c.import_span)
            }
        };
        if !inside(parent, span)
            || span.start < *end
            || span.end >= parent.end
            || !inside(span, tag)
            || tag.start <= span.start
            || tag.end >= span.end
            || !self.imported(span, import)
            || (import.start < self.page.span.end && self.page.span.start < import.end)
        {
            return false;
        }
        *end = span.end;
        match node {
            Layout::Text(t) => {
                budget.bytes += t.value.len();
                valid_text(t, budget.bytes)
            }
            Layout::Row(c) | Layout::Column(c) | Layout::Wrap(c) | Layout::Expanded(c) => {
                if matches!(node, Layout::Expanded(_))
                    && !matches!(
                        c.children.as_slice(),
                        [Layout::Text(_) | Layout::Row(_) | Layout::Column(_)]
                    )
                {
                    return false;
                }
                let mut previous = tag.end;
                let wrap = matches!(node, Layout::Wrap(_));
                !c.children.is_empty()
                    && (!wrap || depth == 2)
                    && c.children.iter().all(|child| {
                        (!wrap || matches!(child, Layout::Text(_)))
                            && self.valid_node(child, span, &mut previous, depth + 1, budget)
                    })
            }
        }
    }
}
