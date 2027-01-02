//! 同端图片和图标的成员绑定由 TypeScript 核对。原始清单与派生声明只用于本次检查。
use super::{Input, inside, layout, state::quoted};
use crate::valid_digest;
use nowui_ir::{
    SourceSpan,
    client::{ImageAttribute, ImageEntry, ImageResources, ImageUse},
    digest, digest_bytes,
};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

pub(super) const INDEX: &str = "src/resources/index.d.ts";
const CATALOG: &str = "src/resources/catalog.json";
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_INTEGER: u64 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Originals {
    binding: String,
    catalog: String,
    declaration: String,
}

pub(super) fn source<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Originals>, D::Error> {
    Originals::deserialize(d).map(Some)
}

fn separate(a: &SourceSpan, b: &SourceSpan) -> bool {
    a.file != b.file || a.end <= b.start || b.end <= a.start
}

fn at(text: &[u16], span: &SourceSpan) -> Option<String> {
    let part = text.get(span.start as usize..span.end as usize)?;
    String::from_utf16(part).ok()
}

fn valid_use(site: &ImageUse, slot: &str) -> bool {
    let attr = &site.attribute_span;
    let name = &site.name_span;
    let member = &site.member_span;
    inside(attr, name)
        && attr.start == name.start
        && (name.end - name.start) as usize == slot.len()
        && name.end < site.span.start
        && inside(attr, &site.span)
        && site.span.end < attr.end
        && inside(&site.span, member)
        && site.span.start < member.start
        && member.end == site.span.end
        && (member.end - member.start) as usize >= site.name.len()
}

struct Display<'a> {
    span: &'a SourceSpan,
    tag_span: &'a SourceSpan,
    import_span: &'a SourceSpan,
    resource_import_span: &'a SourceSpan,
    source: &'a ImageUse,
    fallback: Option<&'a ImageUse>,
    sizes: Option<[&'a ImageAttribute<u64>; 2]>,
    decorative: Option<&'a SourceSpan>,
    accessibility_label: Option<&'a ImageAttribute<String>>,
    resources: &'a ImageResources,
}

fn valid_attributes(image: &Display<'_>) -> bool {
    let mut attrs = vec![&image.source.attribute_span];
    if !valid_use(image.source, "source") {
        return false;
    }
    if let Some(fallback) = image.fallback {
        if !valid_use(fallback, "fallback") || image.source.name == fallback.name {
            return false;
        }
        attrs.push(&fallback.attribute_span);
    }
    for size in image.sizes.into_iter().flatten() {
        if !(1..=MAX_INTEGER).contains(&size.value)
            || !inside(&size.span, &size.value_span)
            || size.value_span.start <= size.span.start
            || size.value_span.end >= size.span.end
        {
            return false;
        }
        attrs.push(&size.span);
    }
    match (image.decorative, image.accessibility_label) {
        (Some(s), None) if s.end.checked_sub(s.start) == Some("decorative".len() as u32) => {
            attrs.push(s)
        }
        (None, Some(label))
            if !label.value.trim().is_empty()
                && inside(&label.span, &label.value_span)
                && label.span.start < label.value_span.start
                && quoted(&label.value_span, &label.value) =>
        {
            attrs.push(&label.span)
        }
        _ => return false,
    }
    attrs.sort_by_key(|s| s.start);
    let mut end = image.tag_span.end;
    attrs.into_iter().all(|s| {
        let ok = inside(image.span, s) && end < s.start && s.end < image.span.end;
        end = s.end;
        ok
    })
}

fn valid_entry(entry: &ImageEntry, item: &Value, raw: &[u16], decl: &[u16]) -> bool {
    let Some(file) = item["file"].as_str() else {
        return false;
    };
    let key = &entry.span;
    let value = |s: &SourceSpan| {
        if s.file != CATALOG || s.start <= key.end {
            return None;
        }
        serde_json::from_str::<Value>(&at(raw, s)?).ok()
    };
    let width = &entry.width_span;
    let height = &entry.height_span;
    let direction = &entry.directional_span;
    item["kind"] == entry.kind
        && valid_digest(&entry.sha256)
        && item["sha256"] == entry.sha256
        && (1..=MAX_BYTES).contains(&(entry.byte_length as usize))
        && file.split_once('.').is_some_and(|(base, ext)| {
            !base.is_empty()
                && !ext.is_empty()
                && base
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                && ext.bytes().all(|c| c.is_ascii_alphanumeric())
        })
        && entry.file == format!("src/resources/{file}")
        && entry.file != CATALOG
        && key.file == CATALOG
        && at(raw, key)
            .and_then(|s| serde_json::from_str::<String>(&s).ok())
            .as_ref()
            == Some(&entry.name)
        && entry.declaration.file == INDEX
        && decl.get(entry.declaration.end as usize) == Some(&u16::from(b':'))
        && at(decl, &entry.declaration).as_ref() == Some(&entry.name)
        && (1..=MAX_INTEGER).contains(&entry.width)
        && (1..=MAX_INTEGER).contains(&entry.height)
        && item["width"].as_f64() == Some(entry.width as f64)
        && item["height"].as_f64() == Some(entry.height as f64)
        && item["directional"] == entry.directional
        && separate(width, height)
        && separate(width, direction)
        && separate(height, direction)
        && value(width).as_ref() == Some(&item["width"])
        && value(height).as_ref() == Some(&item["height"])
        && value(direction).as_ref() == Some(&item["directional"])
}

impl Input {
    pub(super) fn valid_image(&self) -> bool {
        let page = &self.page;
        let root = &page.root;
        let Some(files) = &self.image_source else {
            return false;
        };
        // Stack 仍只选一幅受管图。按原序核两个直属子项，整组绑定本次来源。
        let stack = root.stack.as_deref();
        if let Some(s) = stack {
            let text = &s.text;
            if !self.component_tag(&root.span, &s.span, &s.tag_span, &s.import_span)
                || s.span.start <= root.tag_span.end
                || s.span.end >= root.span.end
                || !inside(&s.span, &s.image.span)
                || s.image.span.start <= s.tag_span.end
                || s.image.decorative.is_none()
                || text.span.start < s.image.span.end
                || text.span.end >= s.span.end
                || !self.component_tag(&s.span, &text.span, &text.tag_span, &text.import_span)
                || !layout::valid_text(text, text.value.len())
            {
                return false;
            }
        }
        let picture = root.image.as_deref().or_else(|| stack.map(|s| &s.image));
        let (image, kind, binding) = match (picture, &root.icon) {
            (Some(i), None) => (
                Display {
                    span: &i.span,
                    tag_span: &i.tag_span,
                    import_span: &i.import_span,
                    resource_import_span: &i.resource_import_span,
                    source: &i.source,
                    fallback: i.fallback.as_ref(),
                    sizes: Some([&i.width, &i.height]),
                    decorative: i.decorative.as_ref(),
                    accessibility_label: i.accessibility_label.as_ref(),
                    resources: &i.resources,
                },
                "image",
                match stack {
                    Some(s) => digest(&(&self.application.id, &self.sdk.abi, &self.sources, s)),
                    None => digest(&(&self.application.id, &self.sdk.abi, &self.sources, i)),
                },
            ),
            (None, Some(i)) => (
                Display {
                    span: &i.span,
                    tag_span: &i.tag_span,
                    import_span: &i.import_span,
                    resource_import_span: &i.resource_import_span,
                    source: &i.source,
                    fallback: None,
                    sizes: None,
                    decorative: i.decorative.as_ref(),
                    accessibility_label: i.accessibility_label.as_ref(),
                    resources: &i.resources,
                },
                "icon",
                digest(&(&self.application.id, &self.sdk.abi, &self.sources, i)),
            ),
            _ => return false,
        };
        let import = image.resource_import_span;
        if page.path != "/"
            || !page.span.file.ends_with(".tsx")
            || !separate(&self.entry, &page.span)
            || !separate(&page.setup_span, &page.path_span)
            || !inside(&root.span, image.span)
            || root.tag_span.end >= image.span.start
            || image.span.end >= root.span.end
            || !inside(image.span, image.tag_span)
            || image.span.start >= image.tag_span.start
            || !self.imported(image.span, image.import_span)
            || import.file != page.span.file
            || !self.valid_source(import)
            || !separate(import, &page.span)
            || !separate(import, &self.entry)
            || self
                .sdk
                .references
                .iter()
                .any(|r| !separate(&r.span, import) || !separate(&r.span, &page.span))
            || !valid_attributes(&image)
        {
            return false;
        }
        // 与前端同序重算。仅核本次静态来源，不能用作目标授权。
        if binding.ok().as_ref() != Some(&files.binding) {
            return false;
        }
        let r = image.resources;
        let Some(index) = self.sources.iter().find(|s| s.file == INDEX) else {
            return false;
        };
        let (raw, decl) = (&files.catalog, &files.declaration);
        if raw.len() > MAX_BYTES
            || decl.len() > MAX_BYTES
            || r.catalog.file != CATALOG
            || r.catalog.length as usize != raw.encode_utf16().count()
            || digest_bytes(raw.as_bytes()).ok().as_ref() != Some(&r.catalog.sha256)
            || r.declaration.file != INDEX
            || r.declaration.start != 0
            || r.declaration.end != index.length
            || index.length as usize != decl.encode_utf16().count()
            || digest_bytes(decl.as_bytes()).ok().as_ref() != Some(&index.sha256)
            || digest(&[raw, decl]).ok().as_ref() != Some(&r.digest)
        {
            return false;
        }
        let Ok(catalog) = serde_json::from_str::<Value>(raw) else {
            return false;
        };
        let raw: Vec<_> = raw.encode_utf16().collect();
        let decl: Vec<_> = decl.encode_utf16().collect();
        let mut sdk = self.sdk.references.iter().filter(|s| s.span.file == INDEX);
        let Some(reference) = sdk.next() else {
            return false;
        };
        if sdk.next().is_some()
            || at(&decl, &reference.span).as_deref() != Some(&format!("\"{}\"", self.sdk.name))
        {
            return false;
        }
        let mut uses = vec![image.source];
        if let Some(fallback) = image.fallback {
            uses.push(fallback);
        }
        uses.sort_by_key(|u| u.span.start);
        uses.len() == r.entries.len()
            && uses.into_iter().zip(&r.entries).all(|(usage, entry)| {
                entry.kind == kind
                    && usage.name == entry.name
                    && valid_entry(entry, &catalog[&entry.name], &raw, &decl)
            })
    }
}
