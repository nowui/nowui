//! 同一原窗同步读取无结果导航的两个静态页。这里不受理点击或切换页面。
use super::texts::{Label, Record, installed};
use super::{Producer, SeqCst, Status, Target, boundary, editor::label, input, owner, required};
use crate::native::{self, Capabilities, Host, Installation, View};

#[repr(C)]
struct NavigationIndex {
    button: Label,
    argument: Label,
    parameter: Label,
    disabled: u32,
    loading: u32,
    navigation: u32,
    destination: u32,
    read: u32,
}

fn index(
    now: &Installation<'_>,
    manifest: &[u8],
    entry: &[u8],
    detail: &[u8],
) -> Result<NavigationIndex, Status> {
    if now.host.target != native::Target::MacOs {
        return Err(Status::Unverified);
    }
    let host = Host {
        capabilities: Capabilities {
            button: true,
            disabled: true,
            loading: true,
            navigate: true,
            parameter: true,
            ..now.host.capabilities
        },
        ..*now.host
    };
    let current = Installation {
        host: &host,
        ..*now
    };
    native::read_navigation(&current, manifest, [entry, detail], |button, parameter| {
        positions(entry, detail, button, parameter)
    })
    .map_err(|_| Status::Unverified)?
}

fn positions(
    entry: &[u8],
    detail: &[u8],
    button: View<'_>,
    parameter: View<'_>,
) -> Result<NavigationIndex, Status> {
    let (
        View::Button {
            label: button,
            disabled,
            loading,
            navigation,
            target,
            argument,
            value,
            ..
        },
        View::Parameter {
            reference,
            parameter,
            name,
        },
    ) = (button, parameter)
    else {
        return Err(Status::Unverified);
    };
    Ok(NavigationIndex {
        button: label(entry, button)?,
        argument: label(
            entry,
            native::Label {
                reference: argument,
                value,
            },
        )?,
        parameter: label(
            detail,
            native::Label {
                reference: parameter,
                value: name,
            },
        )?,
        disabled: disabled.into(),
        loading: loading.into(),
        navigation,
        destination: target,
        read: reference,
    })
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_navigation_index(
    producer: *const Producer,
    target: Target,
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    entry: *const u8,
    entry_length: u32,
    detail: *const u8,
    detail_length: u32,
    out: *mut NavigationIndex,
    index_size: u32,
) -> u32 {
    boundary(|| {
        if index_size != size_of::<NavigationIndex>() as u32 {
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
        let entry = unsafe { input(entry, entry_length)? };
        let detail = unsafe { input(detail, detail_length)? };
        let read = |now: &Installation<'_>| index(now, manifest, entry, detail);
        let index = unsafe { installed(record, size, read)? };
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { out.write(index) };
        Ok(())
    })
}
