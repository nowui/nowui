//! 只回传已经完整核验的原页位置。当前弹窗实例和每次决定的资格由原窗持有。
use super::{
    Producer, SeqCst, Status, Target, boundary, control,
    editor::label,
    input,
    texts::{Label, Record, installed},
};
use crate::native::{self, Capabilities, Host, Installation};

#[repr(C)]
#[derive(Clone, Copy)]
struct DialogIndex {
    installation: Record,
    target: Target,
    display: u64,
    mount: u64,
    open: u32,
    open_initial_ref: u32,
    result: u32,
    button: u32,
    event: u32,
    show: u32,
    show_value_ref: u32,
    read: u32,
    panel: u32,
    open_read: u32,
    confirm: u32,
    update: u32,
    finish: u32,
    finish_value_ref: u32,
    cancel: u32,
    dismiss: u32,
    dismiss_value_ref: u32,
    initial: Label,
    caption: Label,
    title: Label,
    body: Label,
    value: Label,
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_dialog_index(
    producer: *const Producer,
    index: *mut DialogIndex,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
) -> u32 {
    boundary(|| {
        let (window, mut f) =
            unsafe { control::context(producer, index, size, |i| (i.target, i.display, i.mount))? };
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let read = |now: &Installation<'_>| {
            if now.host.target != control::TARGET {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    state: true,
                    button: true,
                    dialog: true,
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
            let Ok(native::View::Dialog(d)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            f.open = d.open;
            f.open_initial_ref = d.open_initial.reference;
            f.result = d.result;
            f.button = d.button;
            f.event = d.event;
            f.show = d.show;
            f.show_value_ref = d.show_value.reference;
            f.read = d.read;
            f.panel = d.panel;
            f.open_read = d.open_read;
            f.confirm = d.confirm;
            f.update = d.update;
            f.finish = d.finish;
            f.finish_value_ref = d.finish_value.reference;
            f.cancel = d.cancel;
            f.dismiss = d.dismiss;
            f.dismiss_value_ref = d.dismiss_value.reference;
            f.initial = label(page, d.initial)?;
            f.caption = label(page, d.caption)?;
            f.title = label(page, d.title)?;
            f.body = label(page, d.body)?;
            f.value = label(page, d.value)?;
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
