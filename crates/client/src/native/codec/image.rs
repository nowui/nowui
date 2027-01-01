//! 角色决定指令顺序。主图与回退即使同摘要，也保留两个具名引用。
use super::*;

pub(super) const IMAGE: u8 = 22;
const SOURCE: u8 = 23;
const FALLBACK: u8 = 24;
const WIDTH: u8 = 25;
const HEIGHT: u8 = 26;
const DECORATIVE: u8 = 27;
const LABEL: u8 = 28;
pub(super) const ICON: u8 = 29;

fn dimension(n: u64) -> bool {
    (1..=(1_u64 << 53) - 1).contains(&n)
}

fn member_valid(m: &ImageMember<impl AsRef<str>>) -> bool {
    let file = m.file.as_ref();
    dimension(m.width)
        && dimension(m.height)
        && (1..=16 * 1024 * 1024).contains(&m.byte_length)
        && file != "src/resources/catalog.json"
        && file
            .strip_prefix("src/resources/")
            .and_then(|s| s.split_once('.'))
            .is_some_and(|(name, ext)| {
                !name.is_empty()
                    && !ext.is_empty()
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                    && ext.bytes().all(|c| c.is_ascii_alphanumeric())
            })
}

impl<'a> Writer<'a> {
    pub(super) fn image(&mut self, image: &'a Image) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(IMAGE, image.reference)?;
        self.member(SOURCE, &image.source, &mut remaining)?;
        if let Some(backup) = &image.fallback {
            self.member(FALLBACK, backup, &mut remaining)?;
            if backup.name == image.source.name {
                return Err(self.fail(E::Encoding));
            }
        }
        for (tag, size) in [(WIDTH, &image.width), (HEIGHT, &image.height)] {
            self.op(tag, size.reference)?;
            if !dimension(size.value) {
                return Err(self.fail(E::Encoding));
            }
            self.code.extend(size.value.to_le_bytes());
        }
        self.access(&image.access, &mut remaining)
    }

    pub(super) fn icon(&mut self, icon: &'a Icon) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(ICON, icon.reference)?;
        self.member(SOURCE, &icon.source, &mut remaining)?;
        self.access(&icon.access, &mut remaining)
    }

    fn access(&mut self, access: &'a ImageAccess, remaining: &mut usize) -> Result<()> {
        match access {
            ImageAccess::Decorative { reference } => self.op(DECORATIVE, *reference),
            ImageAccess::Label { reference, value } => {
                self.op(LABEL, *reference)?;
                charge(remaining, value).map_err(|e| self.fail(e))?;
                self.string(value, false)
            }
        }
    }

    fn member(&mut self, tag: u8, m: &'a ImageMember, remaining: &mut usize) -> Result<()> {
        self.op(tag, m.reference)?;
        if !member_valid(m) {
            return Err(self.fail(E::Encoding));
        }
        for s in [&m.name, &m.file] {
            charge(remaining, s).map_err(|e| self.fail(e))?;
            self.string(s, false)?;
        }
        self.code.extend(m.width.to_le_bytes());
        self.code.extend(m.height.to_le_bytes());
        self.code.push(m.directional.into());
        self.code.extend(m.byte_length.to_le_bytes());
        self.code.extend(m.sha256);
        Ok(())
    }
}

impl<'a> Reader<'a> {
    pub(super) fn image(&mut self, limits: Limits) -> Result<Image<&'a str>> {
        let reference = self.reference;
        let mut remaining = limits.text_bytes.min(MAX.text_bytes);
        self.expect(SOURCE)?;
        let source = self.member(&mut remaining)?;
        let fallback = if self.input.first() == Some(&FALLBACK) {
            self.expect(FALLBACK)?;
            let backup = self.member(&mut remaining)?;
            if backup.name == source.name {
                return Err(self.fail(E::Encoding));
            }
            Some(backup)
        } else {
            None
        };
        let width = self.image_size(WIDTH)?;
        let height = self.image_size(HEIGHT)?;
        let access = self.access(&mut remaining)?;
        Ok(Image {
            reference,
            source,
            fallback,
            width,
            height,
            access,
        })
    }

    pub(super) fn icon(&mut self, limits: Limits) -> Result<Icon<&'a str>> {
        let reference = self.reference;
        let mut remaining = limits.text_bytes.min(MAX.text_bytes);
        self.expect(SOURCE)?;
        let source = self.member(&mut remaining)?;
        let access = self.access(&mut remaining)?;
        Ok(Icon {
            reference,
            source,
            access,
        })
    }

    fn access(&mut self, remaining: &mut usize) -> Result<ImageAccess<&'a str>> {
        Ok(match self.op()? {
            DECORATIVE => ImageAccess::Decorative {
                reference: self.reference,
            },
            LABEL => ImageAccess::Label {
                reference: self.reference,
                value: self.image_string(remaining)?,
            },
            _ => return Err(self.fail(E::Instruction)),
        })
    }

    fn image_string(&mut self, remaining: &mut usize) -> Result<&'a str> {
        let value = self.string(false)?;
        charge(remaining, value).map_err(|e| self.fail(e))?;
        Ok(value)
    }

    fn image_size(&mut self, tag: u8) -> Result<ImageSize> {
        self.expect(tag)?;
        let value = u64::from_le_bytes(self.take(8)?.try_into().unwrap());
        if !dimension(value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(ImageSize {
            reference: self.reference,
            value,
        })
    }

    fn member(&mut self, remaining: &mut usize) -> Result<ImageMember<&'a str>> {
        let m = ImageMember {
            reference: self.reference,
            name: self.image_string(remaining)?,
            file: self.image_string(remaining)?,
            width: u64::from_le_bytes(self.take(8)?.try_into().unwrap()),
            height: u64::from_le_bytes(self.take(8)?.try_into().unwrap()),
            directional: self.flag()?,
            byte_length: self.id()?,
            sha256: self.take(32)?.try_into().unwrap(),
        };
        if !member_valid(&m) {
            return Err(self.fail(E::Encoding));
        }
        Ok(m)
    }
}
