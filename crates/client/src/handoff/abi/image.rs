//! 一次同步核对使用同一批不可变输入。许可来自安装方，不从待验的页面取值。
use super::texts::{Record, installed};
use super::{Status, boundary, input, required};
use crate::native::{
    self, Capabilities, Host, Image, ImageAccess, ImageMember, ImageSize, Installation, Target,
    image::{Approval, Budget, Decode, Images, Pin, Slot, Usage},
    update::Refusal,
};

#[repr(C)]
struct Member {
    name: *const u8,
    file: *const u8,
    original: *const u8,
    name_length: u32,
    file_length: u32,
    byte_length: u32,
    directional: u32,
    width: u64,
    height: u64,
    sha256: [u8; 32],
}

#[repr(C)]
struct Permit {
    approved: Record,
    source: *const Member,
    fallback: *const Member,
    label: *const u8,
    label_length: u32,
    pixel_width: u32,
    pixel_height: u32,
    approval: u64,
    width: u64,
    height: u64,
    row_bytes: u64,
    scratch_bytes: u64,
    original_bytes: u64,
    source_pixels: u64,
    decoded_bytes: u64,
    peak_bytes: u64,
    archive_sha256: [u8; 32],
    installed_sha256: [u8; 32],
}

struct Asset<'a> {
    member: &'a Member,
    name: &'a str,
    file: &'a str,
    original: &'a [u8],
}

unsafe fn text<'a>(ptr: *const u8, len: u32) -> Result<&'a str, Status> {
    let bytes = unsafe { input(ptr, len)? };
    std::str::from_utf8(bytes).map_err(|_| Status::Encoding)
}

impl<'a> Asset<'a> {
    unsafe fn read(ptr: *const Member) -> Result<Self, Status> {
        required(ptr.cast_mut())?;
        let m = unsafe { &*ptr };
        if m.directional > 1 {
            return Err(Status::Argument);
        }
        Ok(Self {
            member: m,
            name: unsafe { text(m.name, m.name_length)? },
            file: unsafe { text(m.file, m.file_length)? },
            original: unsafe { input(m.original, m.byte_length)? },
        })
    }

    fn entry(&self, reference: u32) -> ImageMember<&str> {
        let m = self.member;
        ImageMember {
            reference,
            name: self.name,
            file: self.file,
            width: m.width,
            height: m.height,
            directional: m.directional == 1,
            byte_length: m.byte_length,
            sha256: m.sha256,
        }
    }
}

struct Snapshot<'a> {
    installation: &'a Installation<'a>,
    permit: &'a Permit,
    source: Asset<'a>,
    fallback: Option<Asset<'a>>,
    label: &'a str,
}

impl Images for Snapshot<'_> {
    fn current(&self) -> Result<Approval<'_>, Refusal> {
        let p = self.permit;
        // 绘制面按 RGBA8 紧排。峰值用本次实际预留量，不能把整个上限都算入。
        let scratch_bytes = (4 * u64::from(p.pixel_width))
            .checked_mul(u64::from(p.pixel_height))
            .ok_or(Refusal::Ineligible)?;
        // 前三项为页面、内容、图片。每个实际槽位占用一个引用。
        let width = 5 + u32::from(self.fallback.is_some());
        let reference = width + 2;
        let image = Image {
            reference: 3,
            source: self.source.entry(4),
            fallback: self.fallback.as_ref().map(|f| f.entry(5)),
            width: ImageSize {
                reference: width,
                value: p.width,
            },
            height: ImageSize {
                reference: width + 1,
                value: p.height,
            },
            access: if self.label.is_empty() {
                ImageAccess::Decorative { reference }
            } else {
                ImageAccess::Label {
                    reference,
                    value: self.label,
                }
            },
        };
        Ok(Approval {
            target: Target::MacOs,
            installation: self.installation.generation,
            build_id: self.installation.build_id,
            manifest_sha256: self.installation.manifest_sha256,
            pin: Pin {
                archive_sha256: p.archive_sha256,
                approval: p.approval.try_into().map_err(|_| Refusal::Ineligible)?,
            },
            usage: Usage::Image(image),
            decode: Decode {
                pixel_width: p.pixel_width,
                pixel_height: p.pixel_height,
                row_bytes: p.row_bytes,
                scratch_bytes,
            },
            budget: Budget {
                original_bytes: p.original_bytes,
                source_pixels: p.source_pixels,
                decoded_bytes: p.decoded_bytes,
                scratch_bytes: p.scratch_bytes,
                peak_bytes: p.peak_bytes,
            },
        })
    }

    fn archive_sha256(&self) -> Result<[u8; 32], Refusal> {
        Ok(self.permit.installed_sha256)
    }

    fn original(&self, expected: &Approval<'_>, slot: Slot) -> Result<&[u8], Refusal> {
        if *expected != self.current()? {
            return Err(Refusal::Ineligible);
        }
        match slot {
            Slot::Source => Ok(self.source.original),
            Slot::Fallback => Ok(self.fallback.as_ref().ok_or(Refusal::Ineligible)?.original),
        }
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_check_image(
    record: *const Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    permit: *const Permit,
    approval_size: u32,
    member_size: u32,
) -> u32 {
    boundary(|| {
        if approval_size != size_of::<Permit>() as u32 || member_size != size_of::<Member>() as u32
        {
            return Err(Status::Size);
        }
        let check = |now: &Installation<'_>| {
            if now.host.target != Target::MacOs {
                return Err(Status::Unverified);
            }
            required(permit.cast_mut())?;
            let p = unsafe { &*permit };
            // 声明顺序变化可能不改变页块，批准仍须属于原构建和原安装。
            if p.approved != unsafe { *record } {
                return Err(Status::Stale);
            }
            let images = Snapshot {
                installation: now,
                permit: p,
                source: unsafe { Asset::read(p.source)? },
                fallback: if p.fallback.is_null() {
                    None
                } else {
                    Some(unsafe { Asset::read(p.fallback)? })
                },
                label: unsafe { text(p.label, p.label_length)? },
            };
            let host = Host {
                capabilities: Capabilities {
                    content: true,
                    image: true,
                    ..Default::default()
                },
                ..*now.host
            };
            let current = Installation {
                host: &host,
                images: Some(&images),
                ..*now
            };
            let manifest = unsafe { input(manifest, manifest_length)? };
            let page = unsafe { input(page, page_length)? };
            let checked =
                native::admit(&current, manifest, &[page]).map_err(|_| Status::Unverified)?;
            if !checked.stats().required.image {
                return Err(Status::Unverified);
            }
            Ok(())
        };
        unsafe { installed(record, size, check) }
    })
}
