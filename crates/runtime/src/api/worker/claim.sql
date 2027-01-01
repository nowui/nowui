-- 只看当前有资格的范围。跳过锁定行不能证明队列为空。
WITH picked AS MATERIALIZED (
    SELECT id, due, 160 + 20 * least(segment,cardinality(items)-through) AS cost
    FROM __nowui_task
    WHERE source_revision=$1 AND mapping_revision=$2 AND shard=$3
      AND NOT cancelled AND through < cardinality(items)
      AND due <= statement_timestamp() AND (until_at IS NULL OR until_at <= statement_timestamp())
    ORDER BY due,id LIMIT $4 FOR UPDATE SKIP LOCKED
), budget AS (
    SELECT id,sum(cost) OVER (ORDER BY due,id) AS used FROM picked
), taken AS (
    UPDATE __nowui_task t SET holder=$5, generation=t.generation+1,
        until_at=clock_timestamp()+$6::int * interval '1 millisecond'
    FROM budget b WHERE t.id=b.id AND b.used <= $7
    RETURNING t.id,t.due,t.generation,t.until_at,t.through,t.allow_reject,
        t.items[t.through+1:t.through+t.segment] AS batch
)
SELECT * FROM taken ORDER BY due,id
