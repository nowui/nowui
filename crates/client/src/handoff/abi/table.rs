//! 每次只读原窗的一张固定表。行键与可展示的表头、格文分开交还。
use super::{
    Producer, SeqCst, Status, Target, boundary,
    editor::label,
    input, owner, page_offset, required,
    texts::{Label, Record, installed},
};
use crate::native::{self, Capabilities, Host, Installation};

#[repr(C)]
struct TableIndex {
    reference: u32,
    column_count: u32,
    row_count: u32,
}

#[repr(C)]
struct TableRow {
    reference: u32,
    key_offset: u32,
    key_length: u32,
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_table_index(
    producer: *const Producer,
    target: Target,
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    out: *mut TableIndex,
    index_size: u32,
    rows: *mut TableRow,
    row_size: u32,
    row_capacity: u32,
    labels: *mut Label,
    label_size: u32,
    label_capacity: u32,
) -> u32 {
    boundary(|| {
        if index_size != size_of::<TableIndex>() as u32
            || row_size != size_of::<TableRow>() as u32
            || label_size != size_of::<Label>() as u32
        {
            return Err(Status::Size);
        }
        required(out)?;
        required(rows)?;
        required(labels)?;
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
                    table: true,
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
            let Ok(native::View::Table(table)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            let width = table.columns.len();
            let count = table.rows.len();
            let visible = width * (1 + count);
            if count > row_capacity as usize || visible > label_capacity as usize {
                return Err(Status::Size);
            }

            // 已核表头、行和格文共至多 509 处。先算出全部偏移，失败不写部分结果。
            let mut keys = Vec::with_capacity(count);
            let mut text = Vec::with_capacity(visible);
            for column in table.columns {
                text.push(label(page, column)?);
            }
            for row in table.rows {
                keys.push(TableRow {
                    reference: row.reference,
                    key_offset: page_offset(page, row.key)?,
                    key_length: row.key.len() as u32,
                });
                for cell in row.cells {
                    text.push(label(page, cell)?);
                }
            }
            if window.queue.closed.load(SeqCst) {
                return Err(Status::Closed);
            }
            unsafe {
                rows.copy_from_nonoverlapping(keys.as_ptr(), keys.len());
                labels.copy_from_nonoverlapping(text.as_ptr(), text.len());
                out.write(TableIndex {
                    reference: table.reference,
                    column_count: width as u32,
                    row_count: count as u32,
                });
            }
            Ok(())
        };
        unsafe { installed(record, size, read) }
    })
}
