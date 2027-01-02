//! 只借用本次核准的不可变单页。平台按字节范围读取可见行，无须逐行重验整件。
use super::texts::{Record, installed};
use super::{Status, boundary, input, page_offset, required};
use crate::native::{self, Capabilities, Host, Installation, Target};
#[cfg(target_os = "macos")]
mod tree;

#[repr(C)]
pub(super) struct Row {
    reference: u32,
    key_offset: u32,
    key_length: u32,
    text_offset: u32,
    text_length: u32,
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
impl Row {
    pub(super) fn from_page(
        page: &[u8],
        reference: u32,
        key: &str,
        text: &str,
    ) -> Result<Self, Status> {
        let row = native::ListRow {
            reference,
            key,
            text,
        };
        Ok(output(&row, offsets(page, &row)?))
    }
}

fn offsets(page: &[u8], row: &native::ListRow<&str>) -> Result<[u32; 2], Status> {
    Ok([page_offset(page, row.key)?, page_offset(page, row.text)?])
}

fn output(row: &native::ListRow<&str>, [key_offset, text_offset]: [u32; 2]) -> Row {
    Row {
        reference: row.reference,
        key_offset,
        key_length: row.key.len() as u32,
        text_offset,
        text_length: row.text.len() as u32,
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_list_index(
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    rows: *mut Row,
    row_size: u32,
    capacity: u32,
    count: *mut u32,
) -> u32 {
    boundary(|| {
        if row_size != size_of::<Row>() as u32 {
            return Err(Status::Size);
        }
        required(rows)?;
        required(count)?;
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let read = |now: &Installation<'_>| {
            if !matches!(now.host.target, Target::MacOs | Target::Android) {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    list: true,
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
            let Ok(native::View::List(list)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            if list.rows.len() > capacity as usize {
                return Err(Status::Size);
            }

            for (i, row) in list.rows.iter().enumerate() {
                let item = output(row, offsets(page, row)?);
                unsafe { rows.add(i).write(item) };
            }
            unsafe { count.write(list.rows.len() as u32) };
            Ok(())
        };
        unsafe { installed(record, size, read) }
    })
}

#[repr(C)]
struct Section {
    reference: u32,
    list_reference: u32,
    value_offset: u32,
    value_length: u32,
    label_offset: u32,
    label_length: u32,
    first_row: u32,
    row_count: u32,
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_index_list(
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    sections: *mut Section,
    section_size: u32,
    section_capacity: u32,
    section_count: *mut u32,
    rows: *mut Row,
    row_size: u32,
    row_capacity: u32,
    row_count: *mut u32,
) -> u32 {
    boundary(|| {
        if section_size != size_of::<Section>() as u32 || row_size != size_of::<Row>() as u32 {
            return Err(Status::Size);
        }
        required(sections)?;
        required(section_count)?;
        if row_capacity != 0 {
            required(rows)?;
        }
        required(row_count)?;
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let read = |now: &Installation<'_>| {
            if now.host.target != Target::Ios {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    list: true,
                    index_list: true,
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
            let Ok(native::View::IndexList(index)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            let parts = index.sections;
            let total: usize = parts.iter().map(|s| s.list.rows.len()).sum();
            if parts.len() > section_capacity as usize || total > row_capacity as usize {
                return Err(Status::Size);
            }

            // 2 × 段数 + 行数至多 509。每段暂存 32 字节，每行只留两个偏移。
            let mut headers = Vec::with_capacity(parts.len());
            let mut positions = Vec::with_capacity(total);
            for part in &parts {
                headers.push(Section {
                    reference: part.reference,
                    list_reference: part.list.reference,
                    value_offset: page_offset(page, part.value)?,
                    value_length: part.value.len() as u32,
                    label_offset: page_offset(page, part.label)?,
                    label_length: part.label.len() as u32,
                    first_row: positions.len() as u32,
                    row_count: part.list.rows.len() as u32,
                });
                for row in &part.list.rows {
                    positions.push(offsets(page, row)?);
                }
            }

            // 全部分区和行都已核实，之后不再执行可失败的解析或分配。
            let items = parts.iter().flat_map(|part| &part.list.rows);
            for (i, (row, at)) in items.zip(positions).enumerate() {
                unsafe { rows.add(i).write(output(row, at)) };
            }
            unsafe {
                sections.copy_from_nonoverlapping(headers.as_ptr(), headers.len());
                section_count.write(headers.len() as u32);
                row_count.write(total as u32);
            }
            Ok(())
        };
        unsafe { installed(record, size, read) }
    })
}
