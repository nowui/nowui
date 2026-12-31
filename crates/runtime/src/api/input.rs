use std::collections::BTreeMap;
use std::fmt;

use nowui_ir::{Action, Field, FieldKind, MAX_SAFE_INTEGER};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, value::RawValue};

use super::{Error, Result};
use time::{UtcDateTime, macros::format_description};

pub const MAX_ITEMS: usize = 100;

// 只读取合同声明的对象、数组和标量。原文切片在字段类型确定前不转浮点数。
pub struct Object<'a>(pub BTreeMap<String, &'a RawValue>);

impl<'de> Deserialize<'de> for Object<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Fields;
        impl<'de> Visitor<'de> for Fields {
            type Value = Object<'de>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("输入对象")
            }

            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut fields = BTreeMap::new();
                while let Some((key, value)) = map.next_entry::<String, &RawValue>()? {
                    if fields.len() >= 64 || fields.insert(key, value).is_some() {
                        return Err(de::Error::custom("重复字段或字段过多"));
                    }
                }
                Ok(Object(fields))
            }
        }
        d.deserialize_map(Fields)
    }
}

pub(super) struct Items<'a> {
    rows: Vec<&'a str>,
    pub count: usize,
}

impl<'de> Deserialize<'de> for Items<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Rows;
        impl<'de> Visitor<'de> for Rows {
            type Value = Items<'de>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("输入数组")
            }

            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut rows = Vec::new();
                let mut count = 0;
                while let Some(row) = seq.next_element::<&RawValue>()? {
                    // 超出容量时只计数，不再扩容。重复键也占用输入预算。
                    count += 1;
                    if count <= MAX_ITEMS {
                        rows.push(row.get());
                    }
                }
                Ok(Items { rows, count })
            }
        }
        d.deserialize_seq(Rows)
    }
}

pub fn split<'a>(action: &Action, body: &'a str) -> Result<Vec<&'a str>> {
    let (name, min, max) = match action {
        Action::Command(c) => (&c.items, c.min_items, c.max_items),
        Action::Create(c) => (&c.parent.items, c.parent.min_items, c.parent.max_items),
        Action::Delete(c) => (&c.items, c.min_items, c.max_items),
        Action::Query(_)
        | Action::GroupedQuery(_)
        | Action::BoundedQuery(_)
        | Action::AggregateQuery(_) => {
            return Ok(vec![body]);
        }
    };
    let Object(fields) = object(body)?;
    let raw = fields
        .get(name)
        .filter(|_| fields.len() == 1)
        .ok_or(Error::Input)?;
    let rows = items(raw, min, max)?;
    if rows.is_empty() {
        return Err(Error::Input);
    }
    Ok(rows)
}

pub fn items(raw: &RawValue, min: u32, max: u32) -> Result<Vec<&str>> {
    Items::parse(raw)?.checked(min, max)
}

impl<'a> Items<'a> {
    pub fn parse(raw: &'a RawValue) -> Result<Self> {
        serde_json::from_str(raw.get()).map_err(|_| Error::Input)
    }

    pub fn checked(self, min: u32, max: u32) -> Result<Vec<&'a str>> {
        if self.count > MAX_ITEMS {
            return Err(Error::Limit);
        }
        if !(min..=max).contains(&(self.count as u32)) {
            return Err(Error::Input);
        }
        Ok(self.rows)
    }
}

pub fn object(text: &str) -> Result<Object<'_>> {
    serde_json::from_str(text).map_err(|_| Error::Input)
}

pub fn integer(raw: &RawValue) -> Result<i64> {
    // 协议中的普通整数只接收整数字面量，禁止先取近似值再判断是否为整数。
    raw.get()
        .parse::<i64>()
        .ok()
        .filter(|n| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(n))
        .ok_or(Error::Input)
}

// 十进制字符串必须能按原文往返，拒绝正号、前导零和负零。
pub(super) fn int64(text: &str) -> Result<i64> {
    text.parse::<i64>()
        .ok()
        .filter(|n| n.to_string() == text)
        .ok_or(Error::Input)
}

fn string(raw: &RawValue) -> Result<String> {
    serde_json::from_str(raw.get()).map_err(|_| Error::Input)
}

pub fn version(raw: &RawValue) -> Result<i64> {
    let value = int64(&string(raw)?)?;
    if value <= 0 {
        return Err(Error::Input);
    }
    Ok(value)
}

pub fn key(text: &str) -> Result<uuid::Uuid> {
    let id = uuid::Uuid::try_parse(text).map_err(|_| Error::Input)?;
    if id.to_string() != text {
        return Err(Error::Input);
    }
    Ok(id)
}

// 传输只接受 UTC 的唯一形式。固定六位小数，避免驱动把额外精度截为微秒。
pub(super) fn instant(text: &str) -> Result<UtcDateTime> {
    let format =
        format_description!("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]Z");
    if text.len() != 27 {
        return Err(Error::Input);
    }
    let time = UtcDateTime::parse(text, &format).map_err(|_| Error::Input)?;
    if time.year() < 1 || !time.nanosecond().is_multiple_of(1000) {
        return Err(Error::Input);
    }
    Ok(time)
}

pub fn value(field: &Field, raw: &RawValue) -> Result<Value> {
    if field.nullable && raw.get() == "null" {
        return Ok(Value::Null);
    }
    match field.kind {
        FieldKind::Integer => {
            let n = integer(raw)?;
            if field.min.is_some_and(|m| n < m) {
                return Err(Error::Input);
            }
            Ok(n.into())
        }
        FieldKind::Boolean => serde_json::from_str::<bool>(raw.get())
            .map(Value::Bool)
            .map_err(|_| Error::Input),
        FieldKind::Version => Ok(version(raw)?.into()),
        FieldKind::Reference | FieldKind::PrimaryKey => {
            let text = string(raw)?;
            key(&text)?;
            Ok(text.into())
        }
        // 保持与写入回读的 JSON 编码一致，绑定参数时才转换为驱动类型。
        FieldKind::Int64 => {
            let text = string(raw)?;
            int64(&text)?;
            Ok(text.into())
        }
        FieldKind::Instant => {
            let text = string(raw)?;
            instant(&text)?;
            Ok(text.into())
        }
        FieldKind::Enum => {
            let text = string(raw)?;
            if !field.enum_values.iter().any(|v| v.key == text) {
                return Err(Error::Input);
            }
            Ok(text.into())
        }
        FieldKind::Text => {
            let s = string(raw)?;
            if s.contains('\0') || s.chars().count() > field.max_length.ok_or(Error::Plan)? as usize
            {
                return Err(Error::Input);
            }
            Ok(s.into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_int64_and_positive_version_have_distinct_ranges() {
        for n in [i64::MIN, -1, 0, 1, i64::MAX] {
            assert_eq!(int64(&n.to_string()), Ok(n));
            let raw = RawValue::from_string(format!(r#""{n}""#)).unwrap();
            assert_eq!(version(&raw), if n > 0 { Ok(n) } else { Err(Error::Input) });
        }
        for text in [
            "",
            "-0",
            "01",
            "-01",
            "+1",
            "1e2",
            "1.0",
            " 1",
            "9223372036854775808",
            "-9223372036854775809",
        ] {
            assert_eq!(int64(text), Err(Error::Input));
        }
    }

    #[test]
    fn rejects_noncanonical_or_invalid_instants() {
        for value in [
            "0000-01-01T00:00:00.000000Z",
            "2023-02-29T00:00:00.000000Z",
            "2024-01-01T24:00:00.000000Z",
            "2016-12-31T23:59:60.000000Z",
            "2024-01-01T00:00:00.001Z",
            "2024-01-01T00:00:00.0000001Z",
            "2024-01-01T00:00:00.000000+00:00",
            "infinity",
        ] {
            assert_eq!(instant(value), Err(Error::Input));
        }
    }

    #[test]
    fn nested_arrays_can_be_empty_but_not_silently_truncated() {
        let empty = serde_json::from_str("[]").unwrap();
        assert_eq!(items(empty, 0, 100), Ok(vec![]));
        assert_eq!(items(empty, 1, 100), Err(Error::Input));
        let text = serde_json::to_string(&vec![0; 102]).unwrap();
        assert_eq!(
            items(serde_json::from_str(&text).unwrap(), 0, 100),
            Err(Error::Limit)
        );
    }

    #[test]
    fn counts_repeated_keys_before_applying_global_and_field_limits() {
        let id = "ad1a850c-7f01-4c31-b21b-40ecb2a32243";
        for (count, expected) in [(100, Error::Input), (101, Error::Limit)] {
            let body = serde_json::to_string(&vec![id; count]).unwrap();
            let keys = Items::parse(serde_json::from_str(&body).unwrap()).unwrap();
            assert_eq!(keys.count, count);
            assert_eq!(keys.checked(0, 99), Err(expected));
        }
    }

    #[test]
    fn keys_are_canonical_before_lookup() {
        let valid = "ad1a850c-7f01-4c31-b21b-40ecb2a32243";
        assert!(key(valid).is_ok());
        for invalid in ["a", &valid.to_uppercase(), &valid.replace('-', "")] {
            assert_eq!(key(invalid), Err(Error::Input));
        }
    }

    #[test]
    fn rejects_ambiguous_inputs_before_conversion() {
        assert!(object(r#"{"name":1,"\u006eame":2}"#).is_err());
        for raw in [
            "1.0000000000000001",
            "9007199254740992",
            "1e999",
            "null",
            "true",
        ] {
            assert!(integer(serde_json::from_str(raw).unwrap()).is_err());
        }
        for raw in [r#""01""#, r#""-1""#, r#""9223372036854775808""#, "1"] {
            assert!(version(serde_json::from_str(raw).unwrap()).is_err());
        }
    }
}
