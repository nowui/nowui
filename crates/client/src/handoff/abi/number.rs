//! Android 独立数值输入。持有者核实组字已确认后才交原文，Rust 不持有草稿或选区。
use super::{Status, boundary, required};

#[cfg(target_os = "android")]
#[repr(C)]
struct NumberIndex {
    state: u32,
    initial: u32,
    input: u32,
    read: u32,
    label: super::texts::Label,
    event: u32,
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
unsafe extern "C" fn nowui_android_number_index(
    record: *const super::texts::Record,
    size: u32,
    manifest: *const u8,
    manifest_length: u32,
    page: *const u8,
    page_length: u32,
    out: *mut NumberIndex,
    index_size: u32,
) -> u32 {
    use super::{
        input, page_offset,
        texts::{Label, installed},
    };
    use crate::native::{self, Capabilities, Host, Installation, Target};
    boundary(|| {
        if index_size != size_of::<NumberIndex>() as u32 {
            return Err(Status::Size);
        }
        required(out)?;
        let manifest = unsafe { input(manifest, manifest_length)? };
        let page = unsafe { input(page, page_length)? };
        let read = |now: &Installation<'_>| {
            if now.host.target != Target::Android {
                return Err(Status::Unverified);
            }
            let host = Host {
                capabilities: Capabilities {
                    content: true,
                    state: true,
                    number_input: true,
                    ..Default::default()
                },
                ..*now.host
            };
            let current = Installation {
                host: &host,
                ..*now
            };
            let checked =
                native::admit(&current, manifest, &[page]).map_err(|_| Status::Unverified)?;
            let Ok(native::View::NumberInput(n)) = checked.open(&current, 1) else {
                return Err(Status::Unverified);
            };
            Ok(NumberIndex {
                state: n.state,
                initial: n.initial,
                input: n.input,
                read: n.read,
                label: Label {
                    reference: n.label.reference,
                    offset: page_offset(page, n.label.value)?,
                    length: n.label.value.len() as u32,
                },
                event: n.event,
            })
        };
        let index = unsafe { installed(record, size, read)? };
        unsafe { out.write(index) };
        Ok(())
    })
}

#[repr(u32)]
#[derive(Debug, PartialEq)]
enum Kind {
    Clear,
    Exact,
    Incomplete,
    Format,
    Limit,
}

#[repr(C)]
struct NumberValue {
    kind: Kind,
    length: u32,
    // 最长为负号、0、小数点和 1000 个小数位。
    bytes: [u8; 1003],
}

impl NumberValue {
    fn empty(kind: Kind) -> Self {
        Self {
            kind,
            length: 0,
            bytes: [0; 1003],
        }
    }
}

// 沿用 Core Decimal.parse 的原文语法和规范化次序。独立控件没有字段 scale。
fn classify(text: &str) -> NumberValue {
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if whole.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return NumberValue::empty(Kind::Format);
    }
    if text.ends_with('.') {
        return NumberValue::empty(Kind::Incomplete);
    }
    let whole = whole.trim_start_matches('0');
    let fraction = fraction.trim_end_matches('0');
    // 整数非零时两段之和是系数位数。整数为零时，小数位数已覆盖系数位数。
    if whole.len() + fraction.len() > 1000 {
        return NumberValue::empty(Kind::Limit);
    }
    let nonzero = !whole.is_empty() || !fraction.is_empty();
    let sign = if nonzero && text.starts_with('-') {
        "-"
    } else {
        ""
    };
    let integer = if whole.is_empty() { "0" } else { whole };
    let point = if fraction.is_empty() { "" } else { "." };
    let mut result = NumberValue::empty(Kind::Exact);
    for part in [sign, integer, point, fraction] {
        let offset = result.length as usize;
        result.bytes[offset..offset + part.len()].copy_from_slice(part.as_bytes());
        result.length += part.len() as u32;
    }
    result
}

#[cfg_attr(target_os = "android", unsafe(no_mangle))]
unsafe extern "C" fn nowui_android_number_value(
    units: *const u16,
    count: u32,
    out: *mut NumberValue,
    value_size: u32,
) -> u32 {
    boundary(|| {
        if value_size != size_of::<NumberValue>() as u32 {
            return Err(Status::Size);
        }
        required(out)?;
        let value = match count {
            0 => NumberValue::empty(Kind::Clear),
            1..=1024 => {
                required(units.cast_mut())?;
                let raw = unsafe { std::slice::from_raw_parts(units, count as usize) };
                let text = String::from_utf16(raw).map_err(|_| Status::Encoding)?;
                classify(&text)
            }
            _ => NumberValue::empty(Kind::Limit),
        };
        unsafe { out.write(value) };
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(text: &str, expected: Kind, canonical: &str) {
        let units: Vec<_> = text.encode_utf16().collect();
        let mut out = NumberValue::empty(Kind::Format);
        let status = unsafe {
            nowui_android_number_value(
                units.as_ptr(),
                units.len() as u32,
                &mut out,
                size_of::<NumberValue>() as u32,
            )
        };
        assert_eq!(status, Status::Ok as u32);
        assert_eq!(out.kind, expected);
        assert_eq!(&out.bytes[..out.length as usize], canonical.as_bytes());
    }

    #[test]
    fn confirmed_decimal_keeps_clear_and_unfinished_distinct_from_zero() {
        check("", Kind::Clear, "");
        check("-0.00", Kind::Exact, "0");
        check("001.20", Kind::Exact, "1.2");
        check("9007199254740993.01", Kind::Exact, "9007199254740993.01");
        check("-1.", Kind::Incomplete, "");
        for text in ["-", ".1", "1e2", "1.2.", "１"] {
            check(text, Kind::Format, "");
        }
    }

    #[test]
    fn lengths_are_checked_before_reading_and_after_normalizing() {
        check(&"0".repeat(1024), Kind::Exact, "0");
        check(&"9".repeat(1001), Kind::Limit, "");
        let longest = format!("-0.{}1", "0".repeat(999));
        check(&longest, Kind::Exact, &longest);
        check(&format!("{longest}1"), Kind::Limit, "");
        let size = size_of::<NumberValue>() as u32;
        let mut out = NumberValue::empty(Kind::Exact);
        unsafe {
            assert_eq!(
                nowui_android_number_value(std::ptr::null(), 1025, &mut out, size),
                Status::Ok as u32
            );
            assert_eq!(out.kind, Kind::Limit);
            assert_eq!(
                nowui_android_number_value(&0xd800, 1, &mut out, size),
                Status::Encoding as u32
            );
            assert_eq!(
                nowui_android_number_value(std::ptr::null(), 0, &mut out, size - 1),
                Status::Size as u32
            );
            assert_eq!(out.kind, Kind::Limit);
        }
    }
}
