//! 只对原窗交付静态输入绑定。当前编辑值与原生输入法状态不进入页块。
use super::texts::{Label, Record, installed};
use super::{Producer, SeqCst, Status, Target, boundary, input, owner, page_offset, required};
use crate::native::{self, Capabilities, Host, Installation};

#[repr(C)]
struct InputIndex {
    state: u32,
    input: u32,
    read: u32,
    event: u32,
    parameter: u32,
    update: u32,
    argument: u32,
    echo: u32,
    initial: Label,
    label: Label,
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_input_index(
    producer: *const Producer,
    target: Target,
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    out: *mut InputIndex,
    index_size: u32,
) -> u32 {
    boundary(|| {
        if index_size != size_of::<InputIndex>() as u32 {
            return Err(Status::Size);
        }
        required(out)?;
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
            if !cfg!(target_os = "macos") || now.host.target != native::Target::MacOs {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    state: true,
                    input: true,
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
            let Ok(native::View::Input(i)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            let label = |s: native::Label<'_>| -> Result<Label, Status> {
                Ok(Label {
                    reference: s.reference,
                    offset: page_offset(page, s.value)?,
                    length: s.value.len() as u32,
                })
            };
            Ok(InputIndex {
                state: i.state,
                input: i.input,
                read: i.read,
                event: i.event,
                parameter: i.parameter,
                update: i.update,
                argument: i.argument,
                echo: i.echo,
                initial: label(i.initial)?,
                label: label(i.label)?,
            })
        };
        let index = unsafe { installed(record, size, read)? };
        // 消费端可能在核验期间离开。
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { out.write(index) };
        Ok(())
    })
}
