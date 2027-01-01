//! 只借用本次核准的不可变单页。平台按字节范围读取可见行，无须逐行重验整件。
use super::texts::{Record, installed};
use super::{Status, boundary, input, required};
use crate::native::{self, Capabilities, Host, Installation, Target};

#[repr(C)]
struct Row {
    reference: u32,
    key_offset: u32,
    key_length: u32,
    text_offset: u32,
    text_length: u32,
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

            // 解码器直接借用原页。这里只给相对位置，不向外传递借用指针。
            let offset = |s: &str| {
                s.as_ptr()
                    .addr()
                    .checked_sub(page.as_ptr().addr())
                    .filter(|&i| i <= page.len() && s.len() <= page.len() - i)
                    .ok_or(Status::Unverified)
            };
            for (i, row) in list.rows.iter().enumerate() {
                let output = Row {
                    reference: row.reference,
                    key_offset: offset(row.key)? as u32,
                    key_length: row.key.len() as u32,
                    text_offset: offset(row.text)? as u32,
                    text_length: row.text.len() as u32,
                };
                unsafe { rows.add(i).write(output) };
            }
            unsafe { count.write(list.rows.len() as u32) };
            Ok(())
        };
        unsafe { installed(record, size, read) }
    })
}
