use nowui_ir::{ApiPlan, Field, FieldKind, Projection};
use serde_json::Value;
use std::io::{self, Write};

use super::{Error, Result, field, input, model};

const MAX_BYTES: usize = 256 * 1024;
pub const MAX_ITEMS: usize = 1024;

// 数据库的 JSON 可带字段间空格。读取时限住中间字节，最终交付按实际编码精确核算。
#[derive(Default)]
pub struct ReadBudget(usize);
impl ReadBudget {
    pub fn row(&mut self, row: &tokio_postgres::Row, index: usize) -> Result<Value> {
        let raw: &str = row.try_get(index)?;
        self.0 += raw.len();
        if self.0 > MAX_BYTES * 2 {
            return Err(Error::Limit);
        }
        serde_json::from_str(raw).map_err(|_| Error::Database)
    }
}

fn valid_scalar(column: &Field, nullable_path: bool, value: &Value) -> bool {
    if value.is_null() {
        return nullable_path || column.nullable;
    }
    match column.kind {
        // 只接受整数类型的 JSON 数字。小数、指数或溢出被解析为浮点时不能再转回整数。
        FieldKind::Integer => value
            .as_i64()
            .is_some_and(|n| input::integer_range(column).contains(&n)),
        FieldKind::Boolean => value.is_boolean(),
        // 其余关联标量沿用目标列的字符串编码，包括 UUID、版本和时间。
        _ => value.is_string(),
    }
}

// 每个投影按实际来源解析一次，按公开名在各行核值。可空列也必须有键。
pub(super) fn check_scalars<'a>(
    plan: &ApiPlan,
    source: &str,
    projection: &[Projection],
    rows: impl Iterator<Item = &'a Value> + Clone,
) -> Result<()> {
    let base = model(plan, source)?;
    for output in projection {
        let table = model(plan, &output.field.model)?;
        let column = field(table, &output.field.field)?;
        if output.field.via.is_none()
            && !matches!(column.kind, FieldKind::Integer | FieldKind::Boolean)
        {
            continue;
        }
        let nullable_path = super::read::relation(base, table, output.field.via.as_deref())?
            .is_some_and(|fk| fk.nullable);
        for row in rows.clone() {
            let value = row.get(&output.name).ok_or(Error::Database)?;
            if !valid_scalar(column, nullable_path, value) {
                return Err(Error::Database);
            }
        }
    }
    Ok(())
}

struct Body(Vec<u8>);

impl Write for Body {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() > MAX_BYTES - self.0.len() {
            return Err(io::Error::other("响应字节超限"));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn check(value: &Value, remaining: &mut usize, depth: usize) -> Result<()> {
    if depth > 12 {
        return Err(Error::Limit);
    }
    match value {
        Value::Array(values) => {
            *remaining = remaining.checked_sub(values.len()).ok_or(Error::Limit)?;
            for child in values {
                check(child, remaining, depth + 1)?;
            }
        }
        Value::Object(fields) => {
            if fields.len() > 64 {
                return Err(Error::Limit);
            }
            for child in fields.values() {
                check(child, remaining, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// 输出先经过同一预算检查。带结果的写操作须在提交前调用，HTTP 只交付已编码的结果。
pub fn encode(value: &Value) -> Result<Vec<u8>> {
    let mut remaining = MAX_ITEMS;
    check(value, &mut remaining, 1)?;
    let mut body = Body(Vec::new());
    serde_json::to_writer(&mut body, value).map_err(|_| Error::Limit)?;
    Ok(body.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn limits_all_arrays_and_encoded_utf8_bytes() {
        let mut page = json!({"list":[{"items":vec![0;1023]}]});
        assert!(encode(&page).is_ok());
        page["list"][0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!(0));
        assert_eq!(encode(&page), Err(Error::Limit));
        let mut s = "甲".repeat((MAX_BYTES - 2) / 3);
        s.push_str(&"x".repeat(MAX_BYTES - 2 - s.len()));
        assert_eq!(encode(&Value::String(s.clone())).unwrap().len(), MAX_BYTES);
        s.push('a');
        assert_eq!(encode(&Value::String(s)), Err(Error::Limit));
    }
}
