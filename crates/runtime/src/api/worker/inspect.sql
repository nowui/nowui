-- 记录和进度来自同一快照。只交一页；核对前缀时不把计数当作原项身份。
WITH task AS (
    SELECT * FROM __nowui_task
    WHERE id=$1 AND source_revision=$2 AND mapping_revision=$3 AND shard=$4
), summary AS (
    SELECT count(*)::int AS recorded, count(r.reason)::int AS rejected,
           bool_and(r.position<=t.through AND r.item=t.items[r.position]
                AND (t.allow_reject OR r.reason IS NULL) AND a.audit IS NOT NULL
                AND a.generation<=t.generation AND r.position BETWEEN a.starts AND a.ends) AS valid
    FROM task t JOIN __nowui_task_record r ON r.task=t.id
    LEFT JOIN __nowui_task_audit a ON a.audit=r.audit AND a.task=r.task
)
SELECT t.through,cardinality(t.items) AS total,t.cancelled,t.generation,t.until_at,
       t.due,s.rejected,s.recorded=t.through AND coalesce(s.valid,s.recorded=0) AS valid,
       p.position,p.item,p.reason,p.audit
FROM task t CROSS JOIN summary s
LEFT JOIN LATERAL (
    SELECT position,item,reason,audit FROM __nowui_task_record WHERE task=t.id AND position>$5
    ORDER BY position LIMIT 100
) p ON true ORDER BY p.position
