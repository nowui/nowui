//! 客户端与服务端共用的固定宽度时间格式。只接受规范原文，不补精度或猜测时区。
use time::{Date, PrimitiveDateTime, Time, UtcDateTime, macros::format_description};

pub fn date(text: &str) -> Option<Date> {
    if text.len() != 10 {
        return None;
    }
    let day = Date::parse(text, &format_description!("[year]-[month]-[day]")).ok()?;
    (day.year() >= 1).then_some(day)
}

pub fn clock(text: &str) -> Option<Time> {
    if text.len() != 15 {
        return None;
    }
    let format = format_description!("[hour]:[minute]:[second].[subsecond digits:6]");
    let time = Time::parse(text, &format).ok()?;
    // 拒绝闰秒等不能按原值编码为六位微秒的输入。
    time.nanosecond().is_multiple_of(1000).then_some(time)
}

pub fn local(text: &str) -> Option<PrimitiveDateTime> {
    let (day, time) = text.split_once('T')?;
    Some(PrimitiveDateTime::new(date(day)?, clock(time)?))
}

/// 瞬时值只接受带 Z 的六位微秒 UTC 原文。通过后可直接按原文排序和传递。
pub fn instant(text: &str) -> Option<UtcDateTime> {
    let utc = local(text.strip_suffix('Z')?)?;
    Some(UtcDateTime::new(utc.date(), utc.time()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_millisecond_keeps_both_instants() {
        let earlier = instant("2024-02-29T23:59:59.123456Z").unwrap();
        let later = instant("2024-02-29T23:59:59.123457Z").unwrap();
        assert_eq!(earlier.millisecond(), later.millisecond());
        assert_eq!((later - earlier).whole_microseconds(), 1);
        assert!(instant("2024-02-29T23:59:59.123Z").is_none());
    }
}
