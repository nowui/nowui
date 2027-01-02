use std::collections::BTreeMap;
use std::fmt;
use std::ops::RangeInclusive;

use nowui_ir::{
    Action, Command, Field, FieldKind, InputConstraint, MAX_SAFE_INTEGER, VariantCommand,
};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, value::RawValue};

use super::{Error, Result, Trace, calendar, decimal};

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

pub(super) struct Request<'a, 'p> {
    pub rows: Vec<&'a str>,
    pub update: Option<&'p Command>,
}

// 按判别值只选择一次。先留存已确认的分支位置，再检查该支的整个数组。
fn variant<'a, 'p>(
    spec: &'p VariantCommand,
    body: &'a str,
    trace: &mut Trace,
) -> Result<Request<'a, 'p>> {
    let Object(root) = object(body)?;
    let source = root.get(&spec.source).ok_or(Error::Input)?;
    let Object(fields) = object(source.get())?;
    let tag = string(fields.get(&spec.tag).ok_or(Error::Input)?)?;
    let (index, branch) = spec
        .branches
        .iter()
        .enumerate()
        .find(|(_, branch)| branch.name == tag)
        .ok_or(Error::Input)?;
    trace.branch_index = Some(index);
    if root.len() != 1 || fields.len() != 2 {
        return Err(Error::Input);
    }
    let cmd = &branch.command;
    let items = Items::parse(fields.get(&cmd.items).ok_or(Error::Input)?)?;
    trace.input_count = Some(items.count);
    Ok(Request {
        rows: items.checked(cmd.min_items, cmd.max_items)?,
        update: Some(cmd),
    })
}

pub(super) fn split<'a, 'p>(
    action: &'p Action,
    body: &'a str,
    trace: &mut Trace,
) -> Result<Request<'a, 'p>> {
    let mut update = None;
    let rows = match action {
        Action::Authentication(_) => return Err(Error::Plan),
        Action::VariantCommand(spec) => return variant(spec, body, trace),
        Action::Command(c) => {
            update = Some(c);
            batch(body, &c.items, c.min_items, c.max_items, trace)?
        }
        Action::Delete(c) => batch(body, &c.items, c.min_items, c.max_items, trace)?,
        // 创建、整组保存和有界读取各自在实际展开时计数。
        Action::Create(c) => {
            direct(body, &c.parent.items)?.checked(c.parent.min_items, c.parent.max_items)?
        }
        Action::CollectionSave(_) | Action::BoundedQuery(_) => vec![body],
        Action::Query(_)
        | Action::CollectionQuery(_)
        | Action::GroupedQuery(_)
        | Action::TotalQuery(_)
        | Action::AggregateQuery(_) => {
            trace.input_count = Some(1);
            vec![body]
        }
    };
    Ok(Request { rows, update })
}

fn batch<'a>(
    body: &'a str,
    name: &str,
    min: u32,
    max: u32,
    trace: &mut Trace,
) -> Result<Vec<&'a str>> {
    let items = direct(body, name);
    // 确定读完整个数组后才有项数。超限保留原总数，未读完不能记为空数组。
    trace.input_count = items.as_ref().ok().map(|items| items.count);
    items?.checked(min, max)
}

fn direct<'a>(body: &'a str, name: &str) -> Result<Items<'a>> {
    let Object(fields) = object(body)?;
    let raw = fields
        .get(name)
        .filter(|_| fields.len() == 1)
        .ok_or(Error::Input)?;
    Items::parse(raw)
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

// 计划装入时拒绝空交集。建表、输入、驱动绑定和投影回读都使用同一范围。
pub(super) fn integer_range(field: &Field) -> RangeInclusive<i64> {
    let min = field
        .min
        .unwrap_or(-MAX_SAFE_INTEGER)
        .max(-MAX_SAFE_INTEGER);
    let max = field.max.unwrap_or(MAX_SAFE_INTEGER).min(MAX_SAFE_INTEGER);
    min..=max
}

// 装入计划时按实际参与筛选或赋值的列核对。请求别名不能代替原字段身份。
pub(super) fn validate_constraint(field: &Field, rule: Option<&InputConstraint>) -> Result<()> {
    let Some(rule) = rule else { return Ok(()) };
    let source = &rule.source_span;
    if rule.field_id != field.id
        || source.file.is_empty()
        || source.file != rule.span.file
        || source.start >= source.end
        || source.end > rule.span.start
        || rule.span.start >= rule.span.end
    {
        return Err(Error::Plan);
    }
    if rule.nullable == Some(true)
        || !matches!(
            field.kind,
            FieldKind::Text | FieldKind::Integer | FieldKind::Boolean
        )
    {
        return Err(Error::Plan);
    }
    if let Some(length) = rule.max_length
        && (field.kind != FieldKind::Text || length == 0 || length > field.max_length.unwrap_or(0))
    {
        return Err(Error::Plan);
    }
    if rule.min.is_some() || rule.max.is_some() {
        let (lower, upper) = integer_range(field).into_inner();
        let min = rule.min.unwrap_or(lower);
        let max = rule.max.unwrap_or(upper);
        if field.kind != FieldKind::Integer || min < lower || max > upper || min > max {
            return Err(Error::Plan);
        }
    } else if rule.max_length.is_none() && rule.nullable.is_none() {
        return Err(Error::Plan);
    }
    Ok(())
}

// 十进制字符串必须能按原文往返，拒绝正号、前导零和负零。
pub(super) fn int64(text: &str) -> Result<i64> {
    text.parse::<i64>()
        .ok()
        .filter(|n| n.to_string() == text)
        .ok_or(Error::Input)
}

pub(super) fn string(raw: &RawValue) -> Result<String> {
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

// 保持与写入回读的 JSON 编码一致，绑定参数时才转换为驱动类型。
fn checked_string<T>(raw: &RawValue, parse: impl FnOnce(&str) -> Result<T>) -> Result<Value> {
    let text = string(raw)?;
    parse(&text)?;
    Ok(text.into())
}

pub fn value(field: &Field, raw: &RawValue) -> Result<Value> {
    request_value(field, raw, None)
}

pub(super) fn valid_text(value: &str, max: u32) -> bool {
    !value.contains('\0') && value.chars().count() <= max as usize
}

// 缺项由各用途决定。只校验实际传入的值，不把局部限制写回模型。
pub(super) fn request_value(
    field: &Field,
    raw: &RawValue,
    rule: Option<&InputConstraint>,
) -> Result<Value> {
    if raw.get() == "null" {
        return if field.nullable && rule.and_then(|r| r.nullable) != Some(false) {
            Ok(Value::Null)
        } else {
            Err(Error::Input)
        };
    }
    match field.kind {
        FieldKind::Integer => {
            let n = integer(raw)?;
            if !integer_range(field).contains(&n)
                || rule.and_then(|r| r.min).is_some_and(|min| n < min)
                || rule.and_then(|r| r.max).is_some_and(|max| n > max)
            {
                return Err(Error::Input);
            }
            Ok(n.into())
        }
        FieldKind::Boolean => serde_json::from_str::<bool>(raw.get())
            .map(Value::Bool)
            .map_err(|_| Error::Input),
        FieldKind::Version => Ok(version(raw)?.into()),
        FieldKind::Reference | FieldKind::PrimaryKey => checked_string(raw, key),
        FieldKind::Int64 => checked_string(raw, int64),
        FieldKind::Currency => checked_string(raw, decimal::currency),
        FieldKind::Decimal => {
            let spec = field.decimal.as_ref().ok_or(Error::Plan)?;
            checked_string(raw, |s| decimal::check(spec, s))
        }
        FieldKind::DateOnly => checked_string(raw, calendar::date),
        FieldKind::TimeOnly => checked_string(raw, calendar::clock),
        FieldKind::LocalDateTime => checked_string(raw, calendar::local),
        FieldKind::Instant | FieldKind::CreatedAt | FieldKind::UpdatedAt => {
            checked_string(raw, calendar::instant)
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
            let max = rule
                .and_then(|r| r.max_length)
                .or(field.max_length)
                .ok_or(Error::Plan)?;
            if !valid_text(&s, max) {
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
    fn direct_batches_report_the_complete_length_before_rejection() {
        for (count, max, expected) in [
            (0, 100, Some(Error::Input)),
            (99, 98, Some(Error::Input)),
            (100, 100, None),
            (101, 100, Some(Error::Limit)),
        ] {
            let body = serde_json::json!({"items": vec![0; count]}).to_string();
            let mut trace = Trace::start("build", "operation");
            let result = batch(&body, "items", 1, max, &mut trace);
            assert_eq!(result.err(), expected);
            assert_eq!(serde_json::to_value(&trace).unwrap()["inputCount"], count);
            assert_eq!(trace.sql_count, 0);
            assert_eq!(trace.driver_call_count, 0);
        }
    }

    #[test]
    fn unknown_batch_length_is_distinct_from_an_empty_array() {
        let mut trace = Trace::start("build", "operation");
        assert_eq!(serde_json::to_value(&trace).unwrap()["inputCount"], 0);
        for body in [
            r#"{}"#,
            r#"{"items":{}}"#,
            r#"{"items":[1,2"#,
            r#"{"items":[],"items":[]}"#,
        ] {
            assert_eq!(batch(body, "items", 1, 100, &mut trace), Err(Error::Input));
            assert!(
                serde_json::to_value(&trace)
                    .unwrap()
                    .get("inputCount")
                    .is_none()
            );
        }
    }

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
            "9007199254740990.1",
            "1e-400",
            "9007199254740992",
            "-9007199254740992",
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
