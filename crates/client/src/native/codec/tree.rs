//! 布局按前序写入，每个容器只记录直接子项数。相同文字共用表项，逐次计入正文上限。
use super::*;

pub(super) const ROW: u8 = 11;
pub(super) const COLUMN: u8 = 12;
const EXPANDED: u8 = 13;
pub(super) const WRAP: u8 = 37;

impl<'a> Writer<'a> {
    pub(super) fn layout(&mut self, root: &'a Layout) -> Result<()> {
        if !matches!(root, Layout::Row(_) | Layout::Column(_) | Layout::Wrap(_)) {
            return Err(self.fail(E::Instruction));
        }
        self.node(root, 2, &mut 0)
    }

    fn node(&mut self, node: &'a Layout, depth: usize, text_bytes: &mut usize) -> Result<()> {
        if depth > MAX.depth {
            return Err(self.fail(E::Budget));
        }
        let (tag, container) = match node {
            Layout::Text(text) => {
                self.op(TEXT, text.reference)?;
                if text.value.len() > MAX.text_bytes - *text_bytes {
                    return Err(self.fail(E::Budget));
                }
                *text_bytes += text.value.len();
                return self.string(&text.value, false);
            }
            Layout::Row(c) => (ROW, c),
            Layout::Column(c) => (COLUMN, c),
            Layout::Wrap(c) => (WRAP, c),
            Layout::Expanded(c) => (EXPANDED, c),
        };
        self.op(tag, container.reference)?;
        let children = &container.children;
        if children.is_empty()
            || (tag == WRAP && depth != 2)
            || (tag == EXPANDED
                && (children.len() != 1 || matches!(children[0], Layout::Expanded(_))))
        {
            return Err(self.fail(E::Instruction));
        }
        self.count(children.len())?;
        for child in children {
            if tag == WRAP && !matches!(child, Layout::Text(_)) {
                return Err(self.fail(E::Instruction));
            }
            self.node(child, depth + 1, text_bytes)?;
        }
        Ok(())
    }
}

struct Tree<'h> {
    host: &'h Host,
    used: &'h mut Capabilities,
    open: bool,
    depth: usize,
    text_bytes: usize,
}

impl<'a> Reader<'a> {
    pub(super) fn layout(
        &mut self,
        tag: u8,
        host: &Host,
        used: &mut Capabilities,
        view: Option<&mut Option<View<'a>>>,
    ) -> Result<usize> {
        let mut tree = Tree {
            host,
            used,
            open: view.is_some(),
            depth: 0,
            text_bytes: 0,
        };
        let root = self.node(tag, 2, &mut tree)?;
        if let Some(out) = view {
            *out = root.map(View::Layout);
        }
        Ok(tree.depth)
    }

    fn node(
        &mut self,
        tag: u8,
        depth: usize,
        tree: &mut Tree<'_>,
    ) -> Result<Option<Layout<Label<'a>>>> {
        let limit = tree.host.limits;
        if depth > MAX.depth.min(limit.depth) {
            return Err(self.fail(E::Budget));
        }
        tree.depth = tree.depth.max(depth);
        let reference = self.reference;
        let cap = tree.host.capabilities;
        match tag {
            TEXT => {
                self.require(&mut tree.used.text, cap.text)?;
                let value = self.string(false)?;
                tree.text_bytes += value.len();
                if tree.text_bytes > MAX.text_bytes.min(limit.text_bytes) {
                    return Err(self.fail(E::Budget));
                }
                return Ok(tree
                    .open
                    .then_some(Layout::Text(Label { reference, value })));
            }
            ROW => self.require(&mut tree.used.row, cap.row)?,
            COLUMN => self.require(&mut tree.used.column, cap.column)?,
            WRAP if depth == 2 => self.require(&mut tree.used.wrap, cap.wrap)?,
            EXPANDED => self.require(&mut tree.used.expanded, cap.expanded)?,
            _ => return Err(self.fail(E::Instruction)),
        }
        let n = self.count()?;
        if n == 0 || n > self.refs.len() || (tag == EXPANDED && n != 1) {
            return Err(self.fail(E::Instruction));
        }
        let mut children = Vec::new();
        if tree.open {
            children
                .try_reserve_exact(n)
                .map_err(|_| self.fail(E::Budget))?;
        }
        for _ in 0..n {
            let child = self.op()?;
            if (tag == EXPANDED && child == EXPANDED) || (tag == WRAP && child != TEXT) {
                return Err(self.fail(E::Instruction));
            }
            if let Some(node) = self.node(child, depth + 1, tree)? {
                children.push(node);
            }
        }
        if !tree.open {
            return Ok(None);
        }
        let container = Container {
            reference,
            children,
        };
        Ok(Some(match tag {
            ROW => Layout::Row(container),
            COLUMN => Layout::Column(container),
            WRAP => Layout::Wrap(container),
            EXPANDED => Layout::Expanded(container),
            _ => unreachable!(),
        }))
    }
}
