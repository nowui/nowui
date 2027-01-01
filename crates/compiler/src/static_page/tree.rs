//! 固定树只传可见字段。行键只在编译时排序编号，与可见行号和显示文字无关。
use super::{Error, File, browser_text};
use nowui_ir::client::StaticTree;
use std::collections::HashMap;

pub(super) fn browser<'a>(tree: &'a StaticTree, files: &mut Vec<File>) -> Result<(), Error<'a>> {
    let mut page = File::new(
        "app/page.jsx",
        "import Tree from \"./Tree\"\nexport default function Home() {\n  return <main className=\"root\"><",
    );
    page.mark("tree", &tree.tag_span, "Tree");
    page.contents.push_str(" /></main>\n}\n");
    files.push(page);

    let mut js = File::new(
        "app/Tree.jsx",
        "\"use client\"\nimport { useEffect, useState } from \"react\"\n\nconst label = ",
    );
    js.mark(
        "label",
        &tree.label_span,
        &browser_text(&tree.label, &tree.label_span)?,
    );
    js.contents.push_str("\nconst rows = [\n");

    // 单一原数组内键位置唯一。父键引用已由 CheckedPlan 按直接子数组核实。
    let mut keys: Vec<_> = tree.nodes.iter().collect();
    keys.sort_unstable_by_key(|node| &node.key);
    let ids: HashMap<_, _> = keys
        .iter()
        .enumerate()
        .map(|(i, node)| (node.key_span.start, i))
        .collect();
    for node in &tree.nodes {
        js.contents.push_str("  [");
        js.mark(
            "node",
            &node.key_span,
            &ids[&node.key_span.start].to_string(),
        );
        js.contents.push_str(", ");
        if let Some(parent) = &node.parent_key_span {
            js.mark("parent", parent, &ids[&parent.start].to_string());
        } else {
            js.contents.push_str("null");
        }
        js.contents.push_str(", ");
        js.mark(
            "text",
            &node.text_span,
            &browser_text(&node.text, &node.text_span)?,
        );
        js.contents.push_str("],\n");
    }
    js.contents.push_str("]\n");
    js.contents
        .push_str(include_str!("../../templates/browser/Tree.jsx"));
    files.push(js);
    Ok(())
}
