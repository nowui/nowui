//! 原窗只读选择器的规范初值和来源，原页借用止于本次返回。
use super::{
    Producer, SeqCst, Status, Target, boundary, control,
    editor::label,
    input,
    texts::{Label, Record, installed},
};
use crate::native::{self, Capabilities, Host, Installation, PickerType};

const DATE_ONLY: u32 = 1;
const TIME_ONLY: u32 = 2;

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_check_picker_value(kind: u32, data: *const u8, length: u32) -> u32 {
    boundary(|| {
        let domain = match kind {
            DATE_ONLY => PickerType::DateOnly,
            TIME_ONLY => PickerType::TimeOnly,
            _ => return Err(Status::Argument),
        };
        if length > 15 {
            return Err(Status::Encoding);
        }
        let bytes = unsafe { input(data, length)? };
        let text = std::str::from_utf8(bytes).map_err(|_| Status::Encoding)?;
        if !domain.accepts(text) {
            return Err(Status::Encoding);
        }
        Ok(())
    })
}

#[repr(C)]
#[derive(Clone, Copy)]
struct PickerIndex {
    installation: Record,
    target: Target,
    display: u64,
    mount: u64,
    kind: u32,
    state: u32,
    input: u32,
    read: u32,
    event: u32,
    initial: Label,
    label: Label,
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_picker_index(
    producer: *const Producer,
    index: *mut PickerIndex,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
) -> u32 {
    boundary(|| {
        let (window, mut f) =
            unsafe { control::context(producer, index, size, |f| (f.target, f.display, f.mount))? };
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let read = |now: &Installation<'_>| {
            if now.host.target != control::TARGET {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    state: true,
                    picker_input: true,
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
            let Ok(native::View::PickerInput(p)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            f.kind = match p.kind {
                PickerType::DateOnly => DATE_ONLY,
                PickerType::TimeOnly => TIME_ONLY,
            };
            f.state = p.state;
            f.input = p.input;
            f.read = p.read;
            f.event = p.event;
            f.initial = label(page, p.initial)?;
            f.label = label(page, p.label)?;
            Ok(())
        };
        unsafe { installed(&f.installation, size_of::<Record>() as u32, read)? };
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { index.write(f) };
        Ok(())
    })
}
