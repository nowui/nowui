//! 前序中，降层退出子树，升层只能进入上一项的直接子数组。整树共用一个键范围。
use super::*;

pub(super) const TREE: u8 = 58;
const NODE: u8 = 59;

fn depth(previous: u8, level: u8, limit: usize) -> std::result::Result<usize, E> {
    if level == 0 || level > previous + 1 {
        return Err(E::Instruction);
    }
    let depth = 2 + usize::from(level);
    if depth > MAX.depth.min(limit) {
        return Err(E::Budget);
    }
    Ok(depth)
}

fn valid_text(value: &str) -> bool {
    !value.contains('\0') && state::has_label(value)
}

impl Writer<'_> {
    pub(super) fn fixed_tree(&mut self, tree: &Tree) -> Result<()> {
        self.op(TREE, tree.reference)?;
        let count = tree.nodes.len();
        if count == 0 {
            return Err(self.fail(E::Instruction));
        }
        if count > MAX.nodes - self.refs.len() {
            return Err(self.fail(E::Budget));
        }
        self.count(count)?;
        let mut remaining = MAX.text_bytes;
        self.inline(&tree.label, &mut remaining)?;
        if !valid_text(&tree.label) {
            return Err(self.fail(E::Encoding));
        }
        let mut keys = Vec::with_capacity(count);
        let mut previous = 0;
        for node in &tree.nodes {
            self.op(NODE, node.reference)?;
            depth(previous, node.level, MAX.depth).map_err(|e| self.fail(e))?;
            previous = node.level;
            self.code.push(node.level);
            self.pair(&node.key, &node.text, &mut remaining)?;
            if !list::insert_key(&mut keys, &node.key) || !valid_text(&node.text) {
                return Err(self.fail(E::Encoding));
            }
        }
        Ok(())
    }
}

impl<'a> Reader<'a> {
    pub(super) fn fixed_tree(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        view: Option<&mut Option<View<'a>>>,
    ) -> Result<(usize, usize)> {
        self.require(
            &mut required.tree,
            host.capabilities.tree
                && matches!(host.target, Target::MacOs | Target::Windows | Target::Linux),
        )?;
        if !self.strings.is_empty() {
            return Err(self.fail(E::Encoding));
        }
        let reference = self.reference;
        let count = self.count()?;
        if count == 0 || count != self.refs.len() {
            return Err(self.fail(E::Instruction));
        }
        let scratch = self.scratch(host, count)?;
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        let label = self.utf8(&mut remaining)?;
        if !valid_text(label) {
            return Err(self.fail(E::Encoding));
        }
        let mut keys = self.buffer(count)?;
        let mut nodes = self.buffer(if view.is_some() { count } else { 0 })?;
        let mut previous = 0;
        let mut deepest = 0;
        for _ in 0..count {
            let reference = self.expect(NODE)?;
            self.require(&mut required.text, host.capabilities.text)?;
            let level = self.byte()?;
            let current = depth(previous, level, host.limits.depth).map_err(|e| self.fail(e))?;
            previous = level;
            deepest = deepest.max(current);
            let key = self.utf8(&mut remaining)?;
            let text = self.utf8(&mut remaining)?;
            if !list::insert_key(&mut keys, key) || !valid_text(text) {
                return Err(self.fail(E::Encoding));
            }
            if view.is_some() {
                nodes.push(TreeNode {
                    reference,
                    level,
                    key,
                    text,
                });
            }
        }
        if let Some(out) = view {
            *out = Some(View::Tree(Tree {
                reference,
                label,
                nodes,
            }));
        }
        Ok((scratch, deepest))
    }
}
