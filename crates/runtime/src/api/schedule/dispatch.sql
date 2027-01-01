-- 已锁定同一修订。无触发点的完整搜索区间也要保存进度。
WITH recorded AS (
    INSERT INTO __nowui_trigger(plan,revision,at_us,task)
    SELECT $1::uuid,$2::uuid,at_us,task FROM unnest($3::bigint[],$4::uuid[]) AS t(at_us,task)
    RETURNING at_us
)
UPDATE __nowui_schedule SET through_us=$5
WHERE plan=$1 AND revision=$2 AND through_us IS NOT DISTINCT FROM $6
  AND (through_us IS NULL OR through_us<$5)
  AND (SELECT count(*) FROM recorded)=cardinality($3)
