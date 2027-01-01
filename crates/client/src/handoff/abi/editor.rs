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
        if !cfg!(target_os = "macos") {
            return Err(Status::Unverified);
        }
        let index = unsafe { read_index(native::Target::MacOs, record, size, manifest, page)? };
        // 消费端可能在核验期间离开。
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { out.write(index) };
        Ok(())
    })
}

// 直接持有原窗口的宿主在所属 UI 线程调用，无跨线程队列。
// 只返回本端静态绑定。宿主在接收和使用时逐次核对原挂载。
#[cfg(any(
    target_os = "ios",
    target_os = "android",
    target_env = "ohos",
    target_os = "windows"
))]
#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_scene_input_index(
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
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        #[cfg(target_os = "ios")]
        let target = native::Target::Ios;
        #[cfg(target_os = "android")]
        let target = native::Target::Android;
        #[cfg(target_env = "ohos")]
        let target = native::Target::HarmonyOs;
        #[cfg(target_os = "windows")]
        let target = native::Target::Windows;
        let index = unsafe { read_index(target, record, size, manifest, page)? };
        unsafe { out.write(index) };
        Ok(())
    })
}

unsafe fn read_index(
    target: native::Target,
    record: *const Record,
    size: u32,
    manifest: &[u8],
    page: &[u8],
) -> Result<InputIndex, Status> {
    let read = |now: &Installation<'_>| {
        if now.host.target != target {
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
        let checked = native::admit(&current, manifest, &[page]).map_err(|_| Status::Unverified)?;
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
    unsafe { installed(record, size, read) }
}
