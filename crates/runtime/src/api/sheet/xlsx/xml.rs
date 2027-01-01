//! 只接收已核模板的 SpreadsheetML 子集。所有 XML 结构和实体均由 quick-xml 读取。
use super::{Check, Data, DecodedRow, Reason::*, Stream};
use quick_xml::{
    Reader,
    events::{BytesStart, Event},
};

const MAIN: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE: &str = "http://schemas.openxmlformats.org/package/2006/relationships";

struct Xml<'a, 'b, 'c, 'd> {
    reader: Reader<&'a [u8]>,
    stream: &'b mut Stream<'c, 'd>,
}

fn decimal(s: &str) -> Check<usize> {
    let n = s.parse::<usize>().map_err(|_| Unsupported)?;
    if n.to_string() != s {
        return Err(Unsupported);
    }
    Ok(n)
}

fn attributes<const N: usize>(tag: &BytesStart<'_>, keys: [&str; N]) -> Check<[String; N]> {
    let mut attrs = tag.attributes();
    let mut values = std::array::from_fn(|_| String::new());
    for (k, v) in keys.into_iter().zip(&mut values) {
        let a = attrs.next().ok_or(Unsupported)?.map_err(|_| Integrity)?;
        if a.key.as_ref() != k {
            return Err(Unsupported);
        }
        *v = a
            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
            .map_err(|_| Integrity)?
            .into_owned();
    }
    if attrs.next().is_some() {
        return Err(Unsupported);
    }
    Ok(values)
}

impl<'a, 'b, 'c, 'd> Xml<'a, 'b, 'c, 'd> {
    fn new(data: &'a [u8], stream: &'b mut Stream<'c, 'd>) -> Check<Self> {
        std::str::from_utf8(data).map_err(|_| Integrity)?;
        Ok(Self {
            reader: Reader::from_reader(data),
            stream,
        })
    }
    fn next(&mut self) -> Check<Event<'a>> {
        self.stream.check()?;
        if self.stream.progress.events == self.stream.budget.events {
            return Err(Limit);
        }
        self.stream.progress.events += 1;
        self.reader.read_event().map_err(|_| Integrity)
    }
    fn start(&mut self, expected: &str) -> Check<()> {
        match self.next()? {
            Event::Start(tag) if tag.as_ref() == expected => Ok(()),
            _ => Err(Unsupported),
        }
    }
    fn end(&mut self, expected: &str) -> Check<()> {
        match self.next()? {
            Event::End(tag) if tag.name().as_ref() == expected => Ok(()),
            _ => Err(Unsupported),
        }
    }
    fn empty<const N: usize>(&mut self, name: &str, keys: [&str; N]) -> Check<[String; N]> {
        match self.next()? {
            Event::Empty(t) if t.name().as_ref() == name => attributes(&t, keys),
            _ => Err(Unsupported),
        }
    }
    fn eof(&mut self) -> Check<()> {
        if matches!(self.next()?, Event::Eof) {
            Ok(())
        } else {
            Err(Integrity)
        }
    }
    fn text(&mut self, tag: &str) -> Check<String> {
        let mut result = String::new();
        loop {
            let value = match self.next()? {
                Event::End(e) if e.name().as_ref() == tag => {
                    // OOXML 的转义序列尚未启用，不能按字面量静默下发。
                    if result.as_bytes().windows(7).any(|w| {
                        w.starts_with(b"_x")
                            && w[6] == b'_'
                            && w[2..6].iter().all(u8::is_ascii_hexdigit)
                    }) {
                        return Err(Unsupported);
                    }
                    return Ok(result);
                }
                Event::Text(t) => t.as_ref().to_owned(),
                Event::GeneralRef(r) => quick_xml::escape::unescape(&format!("&{};", r.as_ref()))
                    .map_err(|_| Unsupported)?
                    .into_owned(),
                _ => return Err(Unsupported),
            };
            if value.chars().any(|c| {
                matches!(c, '\u{fffe}' | '\u{ffff}') || c < ' ' && !matches!(c, '\t' | '\n')
            }) {
                return Err(Unsupported);
            }
            self.stream.charge(value.len())?;
            result.push_str(&value);
        }
    }
    fn content(&mut self, path: &str, kind: &str) -> Check<()> {
        let [part, ty] = self.empty("Override", ["PartName", "ContentType"])?;
        if part != path
            || ty
                != format!("application/vnd.openxmlformats-officedocument.spreadsheetml.{kind}+xml")
        {
            return Err(Source);
        }
        Ok(())
    }
    fn relationship(&mut self, index: usize, kind: &str, target: &str) -> Check<()> {
        let [id, ty, path] = self.empty("Relationship", ["Id", "Type", "Target"])?;
        if id != format!("rId{index}") || ty != format!("{REL}/{kind}") || path != target {
            return Err(Source);
        }
        Ok(())
    }
}

// 同一预核的工作簿与清单仍须逐项对应，不能用相同的表数替代工作表身份。
pub(super) fn metadata(i: usize, data: &[u8], names: &[&str], s: &mut Stream<'_, '_>) -> Check<()> {
    let mut x = Xml::new(data, s)?;
    if i == 0 {
        x.start("Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"")?;
        for (ext, ty) in [
            (
                "rels",
                "application/vnd.openxmlformats-package.relationships+xml",
            ),
            ("xml", "application/xml"),
        ] {
            if x.empty("Default", ["Extension", "ContentType"])? != [ext, ty] {
                return Err(Source);
            }
        }
        for n in 1..=names.len() {
            x.content(&format!("/xl/worksheets/sheet{n}.xml"), "worksheet")?;
        }
        x.content("/xl/sharedStrings.xml", "sharedStrings")?;
        x.content("/xl/workbook.xml", "sheet.main")?;
        x.end("Types")?;
    } else if i == 2 {
        x.start(&format!("workbook xmlns=\"{MAIN}\" xmlns:r=\"{REL}\""))?;
        x.start("sheets")?;
        for (i, name) in names.iter().enumerate() {
            let [actual, id, rel] = x.empty("sheet", ["name", "sheetId", "r:id"])?;
            if actual != *name || decimal(&id)? != i + 1 || rel != format!("rId{}", i + 1) {
                return Err(Source);
            }
        }
        x.end("sheets")?;
        x.end("workbook")?;
    } else {
        x.start(&format!("Relationships xmlns=\"{PACKAGE}\""))?;
        if i == 1 {
            x.relationship(1, "officeDocument", "xl/workbook.xml")?
        } else {
            for n in 1..=names.len() {
                x.relationship(n, "worksheet", &format!("worksheets/sheet{n}.xml"))?
            }
            x.relationship(names.len() + 1, "sharedStrings", "sharedStrings.xml")?;
        }
        x.end("Relationships")?;
    }
    x.eof()
}

pub(super) fn strings(data: &[u8], s: &mut Stream<'_, '_>) -> Check<(Vec<String>, usize)> {
    let mut x = Xml::new(data, s)?;
    let Event::Start(tag) = x.next()? else {
        return Err(Unsupported);
    };
    if tag.name().as_ref() != "sst" {
        return Err(Unsupported);
    }
    let [ns, n, unique] = attributes(&tag, ["xmlns", "count", "uniqueCount"])?;
    let (n, unique) = (decimal(&n)?, decimal(&unique)?);
    if ns != MAIN || unique > n {
        return Err(Integrity);
    }
    if n > x.stream.budget.grid.cells || unique > x.stream.budget.strings {
        return Err(Limit);
    }
    let mut strings = Vec::new();
    for _ in 0..unique {
        x.start("si")?;
        x.start("t xml:space=\"preserve\"")?;
        strings.push(x.text("t")?);
        x.end("si")?;
        x.stream.progress.strings += 1;
    }
    x.end("sst")?;
    x.eof()?;
    Ok((strings, n))
}

// 只承认规范 A1 坐标，先核跨度再接受实格，缺格无占位。
fn column(address: &str, row: u32) -> Check<u32> {
    let mut n = 0u32;
    let mut rest = address;
    while let Some(c) = rest.bytes().next().filter(u8::is_ascii_uppercase) {
        n = n
            .checked_mul(26)
            .and_then(|v| v.checked_add(u32::from(c - b'A') + 1))
            .ok_or(Limit)?;
        rest = &rest[1..];
    }
    if n == 0 || rest != row.to_string() {
        return Err(Unsupported);
    }
    Ok(n)
}

impl Xml<'_, '_, '_, '_> {
    fn value(&mut self, kind: &str, strings: &[String], refs: &mut usize) -> Check<Data> {
        if kind == "inlineStr" {
            self.start("is")?;
            self.start("t xml:space=\"preserve\"")?;
            let value = self.text("t")?;
            self.end("is")?;
            return Ok(Data::Inline(value));
        }
        self.start("v")?;
        let v = self.text("v")?;
        match kind {
            "s" => {
                let text = strings.get(decimal(&v)?).ok_or(Integrity)?;
                *refs = refs.checked_sub(1).ok_or(Integrity)?;
                self.stream.charge(text.len())?;
                Ok(Data::Shared(text.clone()))
            }
            "b" if matches!(v.as_str(), "0" | "1") => Ok(Data::Boolean(v == "1")),
            "n" => {
                let i = v.parse::<i64>().map_err(|_| Unsupported)?;
                if i.to_string() != v
                    || i.unsigned_abs() > nowui_ir::MAX_SAFE_INTEGER.unsigned_abs()
                {
                    return Err(Unsupported);
                }
                Ok(Data::Number(v))
            }
            _ => Err(Unsupported),
        }
    }
}

pub(super) fn sheet<'a>(
    data: &[u8],
    s: &mut Stream<'a, '_>,
    shared: &[String],
    refs: &mut usize,
    rows: &mut Vec<DecodedRow<'a>>,
) -> Check<()> {
    let sheet = s.sheet.ok_or(Source)?;
    let grid = s.budget.grid;
    let mut x = Xml::new(data, s)?;
    x.start(&format!("worksheet xmlns=\"{MAIN}\""))?;
    x.start("sheetData")?;
    let mut previous = 0;
    loop {
        let row = match x.next()? {
            Event::End(e) if e.name().as_ref() == "sheetData" => break,
            Event::Start(t) if t.name().as_ref() == "row" => t,
            _ => return Err(Unsupported),
        };
        let [r] = attributes(&row, ["r"])?;
        let number = u32::try_from(decimal(&r)?).map_err(|_| Limit)?;
        x.stream.row = Some(number);
        if number <= previous {
            return Err(Integrity);
        }
        if number > grid.max_row.min(1_048_576) || x.stream.progress.rows == x.stream.budget.rows {
            return Err(Limit);
        }
        previous = number;
        let mut cells = Vec::new();
        let mut last = 0;
        loop {
            let cell = match x.next()? {
                Event::End(e) if e.name().as_ref() == "row" => break,
                Event::Start(t) if t.name().as_ref() == "c" => t,
                _ => return Err(Unsupported),
            };
            let mut attrs = cell.attributes();
            let address = attrs.next().ok_or(Unsupported)?.map_err(|_| Integrity)?;
            if address.key.as_ref() != "r" {
                return Err(Unsupported);
            }
            let col = column(&address.value, number)?;
            x.stream.column = Some(col);
            if col <= last {
                return Err(Integrity);
            }
            if col > grid.max_column.min(16384) || x.stream.progress.cells == grid.cells {
                return Err(Limit);
            }
            let kind = attrs.next().ok_or(Unsupported)?.map_err(|_| Integrity)?;
            if kind.key.as_ref() != "t" || attrs.next().is_some() {
                return Err(Unsupported);
            }
            let value = x.value(&kind.value, shared, refs)?;
            x.end("c")?;
            cells.push((col, value));
            last = col;
            x.stream.progress.cells += 1;
            x.stream.column = None;
        }
        if cells.is_empty() {
            return Err(Unsupported);
        }
        rows.push(DecodedRow {
            sheet,
            number,
            cells,
        });
        x.stream.progress.rows += 1;
        x.stream.row = None;
    }
    x.end("worksheet")?;
    x.eof()
}
