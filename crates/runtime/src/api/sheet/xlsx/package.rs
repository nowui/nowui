use super::{Check, DecodedRow, Reason::*, Stream, Template, xml};
use rawzip::{CompressionMethod as Method, ZipArchive, ZipSliceEntry};
use std::io::Read;

const FIXED: [&str; 5] = [
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
    "xl/_rels/workbook.xml.rels",
    "xl/sharedStrings.xml",
];

pub(super) fn decode<'a>(
    template: &Template<'a>,
    bytes: &[u8],
    s: &mut Stream<'a, '_>,
) -> Check<Vec<DecodedRow<'a>>> {
    let zip = ZipArchive::from_slice(bytes).map_err(|_| Integrity)?;
    let n = FIXED.len() + template.sheets.len();
    if zip.entries_hint() != n as u64 || zip.end_offset() != bytes.len() as u64 {
        return Err(Integrity);
    }
    let mut entries = zip.entries();
    let mut shared = Vec::new();
    let mut rows = Vec::new();
    let mut offset = 0;
    let mut refs = 0;
    for i in 0..n {
        s.check()?;
        let name = if let Some(path) = FIXED.get(i) {
            (*path).to_owned()
        } else {
            let index = i - FIXED.len();
            s.sheet = Some(template.sheets[index]);
            format!("xl/worksheets/sheet{}.xml", index + 1)
        };
        let e = entries
            .next_entry()
            .map_err(|_| Integrity)?
            .ok_or(Integrity)?;
        let part = zip.get_entry(e.wayfinder()).map_err(|_| Integrity)?;
        let local = part.local_header();
        let (_, end) = part.compressed_data_range();
        // 只接受顺序、名称、局部头与目录一致的连续条目。拒绝加密及数据描述符。
        if e.local_header_offset() != offset
            || end > zip.directory_offset()
            || e.file_path().as_ref() != name.as_bytes()
            || local.file_path().as_ref() != name.as_bytes()
            || e.flags().bits() != 0
            || local.flags().bits() != 0
            || e.compression_method() != local.compression_method()
            || e.crc32() != local.crc32()
            || e.compressed_size_hint() != local.compressed_size_hint()
            || e.uncompressed_size_hint() != local.uncompressed_size_hint()
        {
            return Err(Integrity);
        }
        offset = end;
        let data = inflate(part, s)?;
        if i < 4 {
            if data != template.metadata[i] {
                return Err(Source);
            }
            xml::metadata(i, &data, template.sheets, s)?;
        } else if i == 4 {
            (shared, refs) = xml::strings(&data, s)?;
        } else {
            xml::sheet(&data, s, &shared, &mut refs, &mut rows)?;
            s.progress.sheets += 1;
            s.sheet = None;
        }
        s.progress.entries += 1;
    }
    if refs != 0
        || offset != zip.directory_offset()
        || entries.next_entry().map_err(|_| Integrity)?.is_some()
    {
        return Err(Integrity);
    }
    Ok(rows)
}

// 每次至多保留一个有界解压件。长度提示仅用于提前拒绝，读到 EOF 核实大小和 CRC。
fn inflate(part: ZipSliceEntry<'_>, s: &mut Stream<'_, '_>) -> Check<Vec<u8>> {
    let h = part.local_header();
    let len = usize::try_from(h.uncompressed_size_hint()).map_err(|_| Limit)?;
    if len > s.budget.part.min(s.budget.inflated - s.progress.inflated) {
        return Err(Limit);
    }
    let mut raw = part.data();
    let mut deflate = flate2::bufread::DeflateDecoder::new(raw);
    let input: &mut dyn Read = match h.compression_method() {
        Method::STORE => &mut raw,
        Method::DEFLATE => &mut deflate,
        _ => return Err(Unsupported),
    };
    let mut checked = part.verifying_reader(input);
    let mut data = Vec::new();
    data.try_reserve_exact(len).map_err(|_| Limit)?;
    let mut buf = [0; 4096];
    loop {
        s.check()?;
        let bound = (len - data.len()).clamp(1, buf.len());
        let n = checked.read(&mut buf[..bound]).map_err(|_| Integrity)?;
        if n == 0 {
            break;
        }
        if n > len - data.len() {
            return Err(Integrity);
        }
        s.progress.inflated += n;
        data.extend_from_slice(&buf[..n]);
    }
    if data.len() != len
        || (h.compression_method() == Method::DEFLATE
            && deflate.total_in() != h.compressed_size_hint())
    {
        return Err(Integrity);
    }
    Ok(data)
}
