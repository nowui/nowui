//! 同一原窗同步核两块。两种导航各取自己的静态位置，不受理点击或交付结果。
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

#[repr(C)]
struct RouteResultIndex {
    initial: Label,
    title: Label,
    input: Label,
    value: Label,
    state: u32,
    button: u32,
    event: u32,
    wait: u32,
    navigation: u32,
    argument: u32,
    confirmed: u32,
    result_read: u32,
    update: u32,
    read: u32,
    destination: u32,
    parameter: u32,
    result_field: u32,
    finish_button: u32,
    display_read: u32,
    finish_event: u32,
    finish: u32,
    finish_argument: u32,
}

fn result_positions(
    entry: &[u8],
    detail: &[u8],
    source: View<'_>,
    destination: View<'_>,
) -> Result<RouteResultIndex, Status> {
    let (View::RouteWait(w), View::RouteFinish(f)) = (source, destination) else {
        return Err(Status::Unverified);
    };
    Ok(RouteResultIndex {
        initial: label(entry, w.initial)?,
        title: label(entry, w.label)?,
        input: label(entry, w.value)?,
        value: label(detail, f.value)?,
        state: w.state,
        button: w.button,
        event: w.event,
        wait: w.wait,
        navigation: w.navigation,
        argument: w.argument.reference,
        confirmed: w.confirmed,
        result_read: w.result_read.reference,
        update: w.update,
        read: w.read,
        destination: w.target,
        parameter: f.parameter.reference,
        result_field: f.result_field.reference,
        finish_button: f.button,
        display_read: f.read,
        finish_event: f.event,
        finish: f.finish,
        finish_argument: f.argument.reference,
    })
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

unsafe fn read<T>(
    producer: *const Producer,
    target: Target,
    (record, size): (*const Record, u32),
    [manifest, entry, detail]: [(*const u8, u32); 3],
    (out, index_size): (*mut T, u32),
    result: bool,
    project: impl FnOnce(&[u8], &[u8], View<'_>, View<'_>) -> Result<T, Status>,
) -> u32 {
    boundary(|| {
        if index_size != size_of::<T>() as u32 {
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
        let manifest = unsafe { input(manifest.0, manifest.1)? };
        let entry = unsafe { input(entry.0, entry.1)? };
        let detail = unsafe { input(detail.0, detail.1)? };
        let inspect = |now: &Installation<'_>| {
            if now.host.target != native::Target::MacOs {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    button: true,
                    disabled: !result,
                    loading: !result,
                    navigate: true,
                    parameter: true,
                    state: result,
                    route_result: result,
                    ..now.host.capabilities
                },
                ..*now.host
            };
            let current = Installation {
                host: &host,
                ..*now
            };
            native::read_navigation(&current, manifest, [entry, detail], |a, b| {
                project(entry, detail, a, b)
            })
            .map_err(|_| Status::Unverified)?
        };
        let index = unsafe { installed(record, size, inspect)? };
        if window.queue.closed.load(SeqCst) {
            return Err(Status::Closed);
        }
        unsafe { out.write(index) };
        Ok(())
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
    unsafe {
        read(
            producer,
            target,
            (record, size),
            [
                (manifest, manifest_length),
                (entry, entry_length),
                (detail, detail_length),
            ],
            (out, index_size),
            false,
            positions,
        )
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_route_result_index(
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
    out: *mut RouteResultIndex,
    index_size: u32,
) -> u32 {
    unsafe {
        read(
            producer,
            target,
            (record, size),
            [
                (manifest, manifest_length),
                (entry, entry_length),
                (detail, detail_length),
            ],
            (out, index_size),
            true,
            result_positions,
        )
    }
}
