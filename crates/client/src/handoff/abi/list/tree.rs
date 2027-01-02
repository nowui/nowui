//! 按原前序交付整棵树，沿用固定列表的行键与正文范围。折叠和焦点属于本次挂载。
use super::{Record, Row, installed, offsets, output};
use crate::handoff::abi::{
    Producer, SeqCst, Status, Target, boundary, editor::label, input, owner, required, texts::Label,
};
use crate::native::{self, Capabilities, Host, Installation};

#[repr(C)]
struct TreeIndex {
    label: Label,
    count: u32,
}

#[repr(C)]
struct TreeNode {
    row: Row,
    level: u32,
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_tree_index(
    producer: *const Producer,
    target: Target,
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    out: *mut TreeIndex,
    index_size: u32,
    nodes: *mut TreeNode,
    node_size: u32,
    capacity: u32,
) -> u32 {
    boundary(|| {
        if index_size != size_of::<TreeIndex>() as u32 || node_size != size_of::<TreeNode>() as u32
        {
            return Err(Status::Size);
        }
        required(out)?;
        required(nodes)?;
        let window = unsafe { owner(producer)? };
        if target != window.config.target {
            return Err(Status::Stale);
        }
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let read = |now: &Installation<'_>| {
            if now.host.target != native::Target::MacOs {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    tree: true,
                    ..now.host.capabilities
                },
                ..*now.host
            };
            let current = Installation {
                host: &host,
                ..*now
            };
            let checked =
                native::admit(&current, manifest, &[page]).map_err(|_| Status::Unverified)?;
            let Ok(native::View::Tree(tree)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            let count = tree.nodes.len();
            if count > capacity as usize {
                return Err(Status::Size);
            }
            let index = TreeIndex {
                label: label(
                    page,
                    native::Label {
                        reference: tree.reference,
                        value: tree.label,
                    },
                )?,
                count: count as u32,
            };
            // 每项只暂存两个偏移。全部检查成功后再写入，失败不交出局部树。
            let rows = tree.nodes.iter().map(|node| native::ListRow {
                reference: node.reference,
                key: node.key,
                text: node.text,
            });
            let mut positions = Vec::with_capacity(count);
            for row in rows.clone() {
                positions.push(offsets(page, &row)?);
            }
            if window.queue.closed.load(SeqCst) {
                return Err(Status::Closed);
            }
            for (i, (row, at)) in rows.zip(positions).enumerate() {
                let node = TreeNode {
                    row: output(&row, at),
                    level: tree.nodes[i].level.into(),
                };
                unsafe { nodes.add(i).write(node) };
            }
            unsafe { out.write(index) };
            Ok(())
        };
        unsafe { installed(record, size, read) }
    })
}
