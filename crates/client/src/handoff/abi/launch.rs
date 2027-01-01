//! 对应 Apple 宿主内部的 CNowUI/launch.h。没有写入、签验或状态转换入口。
use super::{Status, boundary, input, texts};
use crate::native::{
    Target,
    update::{Launch, Release, Scope, Signal, State},
};
use std::num::NonZeroU64;

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_macos_check_launch_step(
    installation: *const texts::Record,
    size: u32,
    namespace: *const u8,
    serial: u64,
    window: u64,
    revision: u64,
    step: u32,
    previous: *const u8,
    previous_length: u32,
    next: *const u8,
    next_length: u32,
) -> u32 {
    boundary(|| {
        let signal = match step {
            1 => Signal::RootMounted,
            2 => Signal::FirstFrame,
            3 => Signal::AfterFrame,
            _ => return Err(Status::Argument),
        };
        let scope = Scope {
            namespace: unsafe { input(namespace, 32)? }
                .try_into()
                .map_err(|_| Status::Size)?,
            target: Target::MacOs,
        };
        let previous = unsafe { input(previous, previous_length)? };
        let next = unsafe { input(next, next_length)? };
        let check = |now: &crate::native::Installation<'_>| {
            if now.host.target != scope.target {
                return Err(Status::Unverified);
            }
            let launch = Launch {
                scope,
                release: Release {
                    serial: NonZeroU64::new(serial).ok_or(Status::Argument)?,
                    manifest_sha256: now.manifest_sha256,
                },
                generation: now.generation,
                window: NonZeroU64::new(window).ok_or(Status::Argument)?,
            };
            match State::restore(scope, revision, previous)
                .and_then(|state| state.matches_health(launch, signal, next))
            {
                Ok(true) => Ok(()),
                _ => Err(Status::Stale),
            }
        };
        unsafe { texts::installed(installation, size, check) }
    })
}
