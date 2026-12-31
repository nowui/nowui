//! 小数投影与更新共用固定小数位校验，金额按模型内的永久身份关联币种。
use super::{Error, Result, field, model};
use nowui_ir::{ApiPlan, DecimalSpec, Field, FieldKind, FieldRef, Model, OrderBy, Projection};
use std::collections::HashSet;

pub(super) fn validate_field(table: &Model, column: &Field) -> Result<()> {
    if column.kind == FieldKind::Currency && (column.nullable || column.default.is_some()) {
        return Err(Error::Plan);
    }
    if (column.kind == FieldKind::Decimal) != column.decimal.is_some() {
        return Err(Error::Plan);
    }
    let Some(spec) = &column.decimal else {
        return Ok(());
    };
    if !(1..=1000).contains(&spec.precision) || spec.scale > spec.precision {
        return Err(Error::Plan);
    }
    if let Some(currency) = &spec.currency
        && !table
            .fields
            .iter()
            .any(|f| f.id == currency.field_id && f.kind == FieldKind::Currency)
    {
        return Err(Error::Plan);
    }
    Ok(())
}

pub(super) fn currency_id(column: &Field) -> Option<&str> {
    Some(&column.decimal.as_ref()?.currency.as_ref()?.field_id)
}

fn source<'a>(plan: &'a ApiPlan, reference: &FieldRef) -> Result<&'a Field> {
    field(model(plan, &reference.model)?, &reference.field)
}

pub(super) fn projection(plan: &ApiPlan, fields: &[Projection], order: &[OrderBy]) -> Result<()> {
    // 一个模型可经两个外键指向不同行。相同币种字段沿另一角色投影，不能给本行金额配对。
    let mut available = HashSet::new();
    let mut required = Vec::new();
    for output in fields {
        let reference = &output.field;
        let column = source(plan, reference)?;
        if column.kind == FieldKind::Currency {
            available.insert((&reference.model, &reference.via, column.id.as_str()));
        }
        if let Some(id) = currency_id(column) {
            required.push((&reference.model, &reference.via, id));
        }
    }
    if required.iter().any(|key| !available.contains(key)) {
        return Err(Error::Plan);
    }
    for term in order {
        reject_non_projection(source(plan, &term.field)?)?;
    }
    Ok(())
}

pub(super) fn reject_non_projection(column: &Field) -> Result<()> {
    if matches!(column.kind, FieldKind::Decimal | FieldKind::Currency) {
        return Err(Error::Plan);
    }
    Ok(())
}

pub(super) fn currency(text: &str) -> Result<()> {
    if text.len() != 3 || !text.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err(Error::Input);
    }
    Ok(())
}

// 原文按字段 scale 逐位校验。即使尾位为零，也不接受与传输合同不同的精度。
pub(super) fn check(spec: &DecimalSpec, text: &str) -> Result<()> {
    let scale = usize::from(spec.scale);
    let capacity = usize::from(spec.precision.checked_sub(spec.scale).ok_or(Error::Plan)?);
    // 最多比总位数多出符号、小数点和小数点前的零。
    if text.len() > usize::from(spec.precision) + 3 {
        return Err(Error::Input);
    }
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = match unsigned.split_once('.') {
        Some(parts) if scale > 0 => parts,
        None if scale == 0 => (unsigned, ""),
        _ => return Err(Error::Input),
    };
    // 0.x 的整数部分不占有效位，允许 precision 与 scale 相等。
    if whole.is_empty()
        || !whole.bytes().all(|c| c.is_ascii_digit())
        || (whole != "0" && (whole.starts_with('0') || whole.len() > capacity))
        || fraction.len() != scale
        || !fraction.bytes().all(|c| c.is_ascii_digit())
        || (text.starts_with('-') && whole == "0" && fraction.bytes().all(|c| c == b'0'))
    {
        return Err(Error::Input);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_scale_is_exact_even_when_no_whole_digits_fit() {
        let fraction = DecimalSpec {
            precision: 6,
            scale: 6,
            currency: None,
        };
        for valid in ["0.000000", "-0.000001", "0.999999"] {
            check(&fraction, valid).unwrap();
        }
        for invalid in [
            "1.000000",
            "0.0000010",
            "0.00001",
            "-0.000000",
            ".000001",
            "00.000001",
            "+0.000001",
            "1e-6",
            "NaN",
            "Infinity",
            "-Infinity",
        ] {
            assert_eq!(check(&fraction, invalid), Err(Error::Input));
        }
        let integer = DecimalSpec {
            precision: 1000,
            scale: 0,
            currency: None,
        };
        check(&integer, &format!("-{}", "9".repeat(1000))).unwrap();
        assert_eq!(check(&integer, &"9".repeat(1001)), Err(Error::Input));
        for invalid in ["1.", "0.0", "01", "-0", "--2"] {
            assert_eq!(check(&integer, invalid), Err(Error::Input));
        }
        let max_scale = DecimalSpec {
            precision: 1000,
            scale: 1000,
            currency: None,
        };
        check(&max_scale, &format!("0.{}", "9".repeat(1000))).unwrap();
    }
}
