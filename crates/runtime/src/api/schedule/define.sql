-- 持计划事务锁后，最近一段的结束点必须不晚于新段的开始点。
INSERT INTO __nowui_schedule(plan,revision,from_us,until_us,contract)
SELECT $1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::text
WHERE NOT EXISTS (
    SELECT 1 FROM (
        SELECT until_us FROM __nowui_schedule
        WHERE plan=$1 AND from_us<$4 ORDER BY from_us DESC LIMIT 1
    ) previous WHERE previous.until_us>$3
)
