//! 静态文本只借用调用方的输入到返回。准入、整件核验和打开均走原生计划入口。
use super::{Status, VERSION, boundary, current, input, ptr, required};
use crate::native::{self, Capabilities, Host, Installation, MAX, Target};
use std::{collections::BTreeMap, num::NonZeroU64, thread::ThreadId};

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Record {
    version: u32,
    size: u32,
    target: u32,
    generation: u64,
    manifest_sha256: [u8; 32],
    build_id: [u8; 64],
    sdk_abi: [u8; 64],
    theme: [u8; 64],
}

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Label {
    pub(super) reference: u32,
    pub(super) offset: u32,
    pub(super) length: u32,
}

struct Texts {
    thread: ThreadId,
    pages: native::Admitted<'static>,
}

pub(super) unsafe fn installed<T>(
    record: *const Record,
    size: u32,
    check: impl FnOnce(&Installation<'_>) -> Result<T, Status>,
) -> Result<T, Status> {
    if size != size_of::<Record>() as u32 {
        return Err(Status::Size);
    }
    required(record.cast_mut())?;
    let r = unsafe { &*record };
    if r.version != VERSION {
        return Err(Status::Version);
    }
    if r.size != size {
        return Err(Status::Size);
    }
    let target = match r.target {
        1 => Target::MacOs,
        2 => Target::Windows,
        3 => Target::Linux,
        4 => Target::Ios,
        5 => Target::Android,
        6 => Target::HarmonyOs,
        _ => return Err(Status::Argument),
    };
    let host = Host {
        target,
        capabilities: Capabilities {
            content: true,
            text: true,
            ..Default::default()
        },
        limits: MAX,
    };
    fn id(raw: &[u8; 64]) -> Result<&str, Status> {
        std::str::from_utf8(raw).map_err(|_| Status::Encoding)
    }
    check(&Installation {
        generation: NonZeroU64::new(r.generation).ok_or(Status::Stale)?,
        manifest_sha256: r.manifest_sha256,
        build_id: id(&r.build_id)?,
        sdk_abi: id(&r.sdk_abi)?,
        theme: id(&r.theme)?,
        host: &host,
        images: None,
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_admit_texts(
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    out: *mut *mut Texts,
) -> u32 {
    boundary(|| {
        required(out)?;
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let admit = |now: &Installation<'_>| {
            native::admit(now, manifest, &[page])
                .map(native::Admitted::into_owned)
                .map_err(|_| Status::Unverified)
        };
        let pages = unsafe { installed(record, size, admit)? };
        let texts = Box::new(Texts {
            thread: current().id(),
            pages,
        });
        unsafe { out.write(Box::into_raw(texts)) };
        Ok(())
    })
}

unsafe fn check_thread(texts: *const Texts) -> Result<(), Status> {
    required(texts.cast_mut())?;
    if unsafe { &*texts }.thread != current().id() {
        return Err(Status::Thread);
    }
    Ok(())
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_read_texts(
    texts: *const Texts,
    record: *const Record,
    size: u32,
    page: u32,
    labels: *mut Label,
    capacity: u32,
    count: *mut u32,
    utf8: *mut u8,
    bytes: u32,
) -> u32 {
    boundary(|| {
        unsafe { check_thread(texts)? };
        required(labels)?;
        required(count)?;
        required(utf8)?;
        let texts = unsafe { &*texts };
        let open =
            |now: &Installation<'_>| texts.pages.open(now, page).map_err(|_| Status::Unverified);
        let native::View::Texts(values) = (unsafe { installed(record, size, open)? }) else {
            return Err(Status::Unverified);
        };
        if values.len() > capacity as usize {
            return Err(Status::Size);
        }
        // 同文仍有不同引用。重复使用字符串表中的同一份字节，避免按出现次数放大。
        let mut offsets = BTreeMap::new();
        let mut used = 0;
        for label in &values {
            offsets.entry(label.value).or_insert_with(|| {
                let offset = used;
                used += label.value.len();
                offset
            });
        }
        if used > bytes as usize {
            return Err(Status::Size);
        }
        // 头文件要求这些输出均独占至返回。所有容量在第一次写入前核对完毕。
        for (&value, &offset) in &offsets {
            unsafe { ptr::copy_nonoverlapping(value.as_ptr(), utf8.add(offset), value.len()) };
        }
        for (i, item) in values.iter().enumerate() {
            let label = Label {
                reference: item.reference,
                offset: offsets[item.value] as u32,
                length: item.value.len() as u32,
            };
            unsafe { labels.add(i).write(label) };
        }
        unsafe { count.write(values.len() as u32) };
        Ok(())
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_release_texts(texts: *mut Texts) -> u32 {
    boundary(|| {
        unsafe { check_thread(texts)? };
        drop(unsafe { Box::from_raw(texts) });
        Ok(())
    })
}
