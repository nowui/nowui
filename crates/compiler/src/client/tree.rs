//! 只按实际子数组核对前序项。父项由源码包含关系确定，不能拿上一个键替代。
use super::{
    Input, has_label, inside,
    list::{row_field, row_property},
    state::quoted,
};
use nowui_ir::client::{StaticTree, TreeNode};
use std::collections::HashSet;

impl Input {
    pub(super) fn valid_tree(&self, tree: &StaticTree) -> bool {
        let names = [&tree.row_key, &tree.children_key, &tree.text_field];
        if names
            .iter()
            .any(|name| name.is_empty() || *name == "__proto__")
            || tree.row_key == tree.children_key
            || tree.row_key == tree.text_field
            || tree.children_key == tree.text_field
            || !has_label(&tree.label)
            || !quoted(&tree.label_span, &tree.label)
            || !quoted(&tree.children_key_span, &tree.children_key)
            || !self.valid_collection(
                (&tree.span, &tree.tag_span, &tree.import_span),
                (&tree.items_span, &tree.source_span, &tree.array_span),
                (&tree.key_span, &tree.row_key),
            )
        {
            return false;
        }
        // 属性顺序可变。原值前还须容纳对应属性名及等号。
        let mut attributes = [
            (&tree.items_span, "items={"),
            (&tree.key_span, "rowKey="),
            (&tree.children_key_span, "childrenKey="),
            (&tree.label_span, "accessibilityLabel="),
        ];
        attributes.sort_unstable_by_key(|(span, _)| span.start);
        let mut end = tree.tag_span.end;
        for (span, prefix) in attributes {
            if !inside(&tree.span, span) || end >= span.start.saturating_sub(prefix.len() as u32) {
                return false;
            }
            end = span.end;
        }
        end < tree.callback_span.start
            && self.valid_row_read(
                &tree.span,
                &tree.callback_span,
                &tree.row_span,
                &tree.text,
                &tree.text_field,
            )
            && valid_nodes(tree)
    }
}

fn valid_nodes(tree: &StaticTree) -> bool {
    // 页身份、Page、Tree 和每项一个 Text，与固定列表共用页面预算。
    if !(1..=509).contains(&tree.nodes.len()) {
        return false;
    }
    let mut parents: Vec<&TreeNode> = Vec::new();
    let mut keys = HashSet::new();
    let mut bytes = tree.label.len();
    for node in &tree.nodes {
        while parents.last().is_some_and(|p| p.span.end < node.span.start) {
            parents.pop();
        }
        let parent = parents.last();
        let array = parent.map_or(&tree.array_span, |p| &p.children_span);
        bytes += node.key.len() + node.text.len();
        if bytes > 49_152
            || node.key.is_empty()
            || !keys.insert(&node.key)
            || !has_label(&node.text)
            || node.parent_key_span.as_ref() != parent.map(|p| &p.key_span)
            || !inside(array, &node.span)
            || array.start >= node.span.start
            || node.span.end >= array.end
            || !valid_fields(tree, node)
        {
            return false;
        }
        parents.push(node);
    }
    true
}

fn valid_fields(tree: &StaticTree, node: &TreeNode) -> bool {
    let mut fields = [
        (node.key_field_span.start, node.key_span.end),
        (node.text_field_span.start, node.text_span.end),
        (node.children_field_span.start, node.children_span.end),
    ];
    fields.sort_unstable();
    fields.windows(2).all(|pair| pair[0].1 < pair[1].0)
        && row_field(
            &node.span,
            &tree.row_key,
            &node.key_field_span,
            &node.key,
            &node.key_span,
        )
        && row_field(
            &node.span,
            &tree.text_field,
            &node.text_field_span,
            &node.text,
            &node.text_span,
        )
        && row_property(
            &node.span,
            &tree.children_key,
            &node.children_field_span,
            &node.children_span,
        )
        && node.children_span.end - node.children_span.start >= 2
}
