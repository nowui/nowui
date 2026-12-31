//! 传输只接受固定宽度。日期和钟点按本地日历解析，只有显式 Z 表示 UTC。
use super::{Error, Result};
use time::{Date, PrimitiveDateTime, Time, UtcDateTime, macros::format_description};

pub(super) fn date(text: &str) -> Result<Date> {
    if text.len() != 10 {
        return Err(Error::Input);
    }
    let day = Date::parse(text, &format_description!("[year]-[month]-[day]"))
        .map_err(|_| Error::Input)?;
    if day.year() < 1 {
        return Err(Error::Input);
    }
    Ok(day)
}

pub(super) fn clock(text: &str) -> Result<Time> {
    if text.len() != 15 {
        return Err(Error::Input);
    }
    let format = format_description!("[hour]:[minute]:[second].[subsecond digits:6]");
    let time = Time::parse(text, &format).map_err(|_| Error::Input)?;
    // 拒绝闰秒等不能按原值编码为六位微秒的输入。
    if !time.nanosecond().is_multiple_of(1000) {
        return Err(Error::Input);
    }
    Ok(time)
}

pub(super) fn local(text: &str) -> Result<PrimitiveDateTime> {
    let (day, time) = text.split_once('T').ok_or(Error::Input)?;
    Ok(PrimitiveDateTime::new(date(day)?, clock(time)?))
}

pub(super) fn instant(text: &str) -> Result<UtcDateTime> {
    let utc = local(text.strip_suffix('Z').ok_or(Error::Input)?)?;
    Ok(UtcDateTime::new(utc.date(), utc.time()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_values_preserve_the_calendar_and_reject_offsets() {
        assert!(date("2000-02-29").is_ok());
        for invalid in ["1900-02-29", "0000-01-01", "10000-01-01", "infinity"] {
            assert_eq!(date(invalid), Err(Error::Input));
        }
        for invalid in [
            "24:00:00.000000",
            "23:59:60.000000",
            "01:02:03.00000",
            "01:02:03.0000001",
            "01:02:03.000000Z",
        ] {
            assert_eq!(clock(invalid), Err(Error::Input));
        }
        let text = "2024-03-10T02:30:00.000001";
        let value = local(text).unwrap();
        assert_eq!(value.hour(), 2);
        assert_eq!(value.microsecond(), 1);
        for offset in ["Z", "-04:00"] {
            assert_eq!(local(&format!("{text}{offset}")), Err(Error::Input));
        }
        assert_eq!(instant(text), Err(Error::Input));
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
}
