use std::collections::BTreeMap;
use std::fmt;

use nowui_ir::{Action, Field, FieldKind, MAX_SAFE_INTEGER};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, value::RawValue};

use super::{Error, Result};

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

struct Items<'a>(Vec<&'a str>);

impl<'de> Deserialize<'de> for Items<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Rows;
        impl<'de> Visitor<'de> for Rows {
            type Value = Items<'de>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("写入数组")
            }

            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut rows = Vec::new();
                while let Some(row) = seq.next_element::<&RawValue>()? {
                    // 保留一个额外位置识别超限，数组再长也不会继续扩容。
                    if rows.len() <= MAX_ITEMS {
                        rows.push(row.get());
                    }
                }
                Ok(Items(rows))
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
        Action::Query(_) | Action::GroupedQuery(_) => return Ok(vec![body]),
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
    let Items(rows) = serde_json::from_str(raw.get()).map_err(|_| Error::Input)?;
    if rows.len() > MAX_ITEMS {
        return Err(Error::Limit);
    }
    if !(min..=max).contains(&(rows.len() as u32)) {
        return Err(Error::Input);
    }
    Ok(rows)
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

pub fn version(raw: &RawValue) -> Result<i64> {
    let text: String = serde_json::from_str(raw.get()).map_err(|_| Error::Input)?;
    text.parse::<i64>()
        .ok()
        .filter(|n| *n > 0 && n.to_string() == text)
        .ok_or(Error::Input)
}

pub fn key(text: &str) -> Result<uuid::Uuid> {
    let id = uuid::Uuid::try_parse(text).map_err(|_| Error::Input)?;
    if id.to_string() != text {
        return Err(Error::Input);
    }
    Ok(id)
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
            let text: String = serde_json::from_str(raw.get()).map_err(|_| Error::Input)?;
            key(&text)?;
            Ok(text.into())
        }
        FieldKind::Text => {
            let s: String = serde_json::from_str(raw.get()).map_err(|_| Error::Input)?;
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
