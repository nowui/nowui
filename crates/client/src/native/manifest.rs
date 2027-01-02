//! 随包清单。摘要只核对原件，批准、真实安装及切换时机由受信宿主独立确认。
use super::*;
use sha2::{Digest, Sha256};
use std::{borrow::Cow, fmt::Write, num::NonZeroU64};

const MAX_MANIFEST_BYTES: usize = 16 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    pub version: u16,
    pub target: Target,
    pub build_id: String,
    pub sdk_abi: String,
    pub theme: String,
    pub entry: u32,
    pub required: Capabilities,
    pub pages: Vec<PageEntry>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageEntry {
    pub route: String,
    pub bytes: usize,
    pub sha256: String,
    pub references: Vec<u32>,
}

/// 核准的清单摘要和构建来自安装记录，不能从候选中提取。宿主在当前代次内
/// 固定实际可用的 SDK 与主题，每次打开前重新取得快照。
pub struct Installation<'a> {
    pub generation: NonZeroU64,
    pub manifest_sha256: [u8; 32],
    pub build_id: &'a str,
    pub sdk_abi: &'a str,
    pub theme: &'a str,
    pub host: &'a Host,
    /// 独立受信安装来源。无此来源时即使具备指令能力，也不能打开图片或图标。
    pub images: Option<&'a dyn image::Images>,
}

fn error(reason: Reason) -> Failure {
    Failure {
        reason,
        page: 0,
        reference: None,
    }
}

fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn page_digest(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(64);
    for b in Sha256::digest(bytes) {
        write!(hex, "{b:02x}").unwrap();
    }
    hex
}

impl PageEntry {
    pub fn new(route: &str, block: Block<'_>) -> Self {
        Self {
            route: route.to_owned(),
            bytes: block.bytes.len(),
            sha256: page_digest(block.bytes),
            references: block.references.to_vec(),
        }
    }
}

impl Manifest {
    fn check(&self) -> Result<(), Failure> {
        if self.version != VERSION {
            return Err(error(Reason::Version));
        }
        if !(1..=2).contains(&self.pages.len())
            || self.entry != 1
            || !digest(&self.build_id)
            || !digest(&self.sdk_abi)
            || !digest(&self.theme)
        {
            return Err(error(Reason::Manifest));
        }
        let mut next = self.entry;
        for (page, p) in self.pages.iter().enumerate() {
            let fail = |reason| Failure {
                reason,
                page,
                reference: None,
            };
            if !p.route.starts_with('/')
                || p.route.len() > MAX_MANIFEST_BYTES
                || (page > 0 && p.route == self.pages[0].route)
                || !digest(&p.sha256)
                || p.bytes > MAX.page_bytes
            {
                return Err(fail(Reason::Manifest));
            }
            if p.references.is_empty() || p.references.len() > MAX.nodes {
                return Err(fail(Reason::Reference));
            }
            for &r in &p.references {
                if r != next || next as usize > MAX.nodes {
                    return Err(fail(Reason::Reference));
                }
                next += 1;
            }
        }
        Ok(())
    }

    /// 生成与读取共用同一字段次序及大小限制。
    pub fn encode(&self) -> Result<Vec<u8>, Failure> {
        self.check()?;
        let raw = serde_json::to_vec(self).map_err(|_| error(Reason::Manifest))?;
        if raw.len() > MAX_MANIFEST_BYTES {
            return Err(error(Reason::Size));
        }
        Ok(raw)
    }
}

/// 已完整核对的不可变页块。新候选检查失败时，调用方继续持有原版本。
pub struct Admitted<'a> {
    manifest: Manifest,
    digest: [u8; 32],
    generation: NonZeroU64,
    pages: Vec<Cow<'a, [u8]>>,
    stats: Verified,
    pub(super) image_pin: Option<image::Pin>,
}

fn matches_installation(m: &Manifest, current: &Installation<'_>) -> Result<(), Failure> {
    if m.target != current.host.target {
        return Err(error(Reason::Target));
    }
    if m.build_id != current.build_id || m.sdk_abi != current.sdk_abi || m.theme != current.theme {
        return Err(error(Reason::Installation));
    }
    Ok(())
}

/// 只检查数据。调用方在安全冷启动点持有安装快照，成功后才替换旧引用。
pub fn admit<'a>(
    current: &Installation<'_>,
    raw: &[u8],
    pages: &[&'a [u8]],
) -> Result<Admitted<'a>, Failure> {
    let manifest = check_manifest(current, raw, pages.len())?;
    let (stats, [view, _]) = check_pages(
        current,
        &manifest,
        pages,
        [manifest.required.image || manifest.required.icon, false],
    )?;
    let image_pin = match view {
        Some(view) => Some(view.check_image(current, None)?),
        None if !stats.required.image && !stats.required.icon => None,
        _ => return Err(error(Reason::Installation)),
    };
    Ok(Admitted {
        manifest,
        digest: current.manifest_sha256,
        generation: current.generation,
        pages: pages.iter().map(|&p| Cow::Borrowed(p)).collect(),
        stats,
        image_pin,
    })
}

/// 同步借用原安装的按钮和读取页。只交这两种视图，不产生可激活的安装句柄。
#[cfg(target_os = "macos")]
pub(crate) fn read_navigation<T>(
    current: &Installation<'_>,
    raw: &[u8],
    pages: [&[u8]; 2],
    read: impl FnOnce(View<'_>, View<'_>) -> T,
) -> Result<T, Failure> {
    let manifest = check_manifest(current, raw, pages.len())?;
    let (_, [Some(button), Some(detail)]) = check_pages(current, &manifest, &pages, [true, true])?
    else {
        return Err(error(Reason::Navigation));
    };
    Ok(read(button, detail))
}

fn check_manifest(
    current: &Installation<'_>,
    raw: &[u8],
    count: usize,
) -> Result<Manifest, Failure> {
    if raw.len() > MAX_MANIFEST_BYTES {
        return Err(error(Reason::Size));
    }
    let digest: [u8; 32] = Sha256::digest(raw).into();
    if current.manifest_sha256 != digest {
        return Err(error(Reason::Digest));
    }
    let manifest: Manifest = serde_json::from_slice(raw).map_err(|_| error(Reason::Manifest))?;
    if manifest.pages.len() != count || manifest.encode()? != raw {
        return Err(error(Reason::Manifest));
    }
    matches_installation(&manifest, current)?;
    Ok(manifest)
}

fn check_pages<'a>(
    current: &Installation<'_>,
    manifest: &'a Manifest,
    pages: &[&'a [u8]],
    open: [bool; 2],
) -> Result<(Verified, [Option<View<'a>>; 2]), Failure> {
    let mut blocks = Vec::with_capacity(pages.len());
    let mut total = 0;
    let limits = current.host.limits;
    for (page, (entry, &bytes)) in manifest.pages.iter().zip(pages).enumerate() {
        let fail = |reason| Failure {
            reason,
            page,
            reference: Some(entry.references[0]),
        };
        if bytes.len() != entry.bytes
            || bytes.len() > limits.page_bytes
            || bytes.len() > limits.total_bytes.min(MAX.total_bytes) - total
        {
            return Err(fail(Reason::Size));
        }
        total += bytes.len();
        if page_digest(bytes) != entry.sha256 {
            return Err(fail(Reason::Digest));
        }
        blocks.push(Block {
            bytes,
            references: &entry.references,
        });
    }
    let (stats, views) = codec::inspect_pages(current.host, manifest.target, &blocks, open)?;
    if stats.required != manifest.required {
        return Err(error(Reason::Capability));
    }
    Ok((stats, views))
}

impl Admitted<'_> {
    /// 跨语言调用结束后借用失效。只复制已通过全部检查的页块。
    pub(crate) fn into_owned(self) -> Admitted<'static> {
        Admitted {
            manifest: self.manifest,
            digest: self.digest,
            generation: self.generation,
            pages: self
                .pages
                .into_iter()
                .map(|b| Cow::Owned(b.into_owned()))
                .collect(),
            stats: self.stats,
            image_pin: self.image_pin,
        }
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }
    pub fn stats(&self) -> &Verified {
        &self.stats
    }

    /// 宿主只在实际打开时调用。引用必须是页入口，普通节点不能代替页面。
    /// 已核字节在此版本存活期间不可变，宿主能力和预算按本次安装重新检查。
    pub fn open(&self, current: &Installation<'_>, page: u32) -> Result<View<'_>, Failure> {
        if self.digest != current.manifest_sha256 || self.generation != current.generation {
            return Err(error(Reason::Installation));
        }
        matches_installation(&self.manifest, current)?;
        let entries = &self.manifest.pages;
        let index = entries
            .iter()
            .position(|p| p.references[0] == page)
            .ok_or_else(|| error(Reason::Reference))?;
        let blocks = entries
            .iter()
            .zip(&self.pages)
            .map(|(entry, bytes)| Block {
                bytes,
                references: &entry.references,
            })
            .collect::<Vec<_>>();
        let (_, view) = codec::inspect(current.host, self.manifest.target, &blocks, Some(index))?;
        let view = view.ok_or_else(|| error(Reason::Instruction))?;
        if self.stats.required.image || self.stats.required.icon {
            let pin = self.image_pin.ok_or_else(|| error(Reason::Installation))?;
            view.check_image(current, Some(pin))?;
        }
        Ok(view)
    }
}
