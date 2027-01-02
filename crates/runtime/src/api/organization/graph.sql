-- 只按任职去重，不能把深度或整条路径放入递归键。锁后不再向集合外追锁。
WITH RECURSIVE reachable(id) AS (
    SELECT unnest($1::uuid[])
    UNION
    SELECT edge.manager_id FROM reachable v
    CROSS JOIN LATERAL (
        SELECT manager_id FROM __nowui_reporting WHERE appointment_id=v.id LIMIT $3
    ) edge WHERE $2::boolean
), pairs AS MATERIALIZED (
    -- 逐点先取全部出边，顶层用一行空边保留。递归结果只消费一次，
    -- 否则先收齐去重后的点可能在高扇入时遍历远超预算的边。
    SELECT v.id, edge.manager_id FROM reachable v
    LEFT JOIN LATERAL (
        SELECT manager_id FROM __nowui_reporting WHERE appointment_id=v.id LIMIT $3
    ) edge ON true
    LIMIT $4
), grouped AS (
    SELECT id, array_agg(manager_id ORDER BY manager_id)
        FILTER (WHERE manager_id IS NOT NULL) AS managers FROM pairs GROUP BY id
)
SELECT g.id, a.person_id, a.unit_id, a.post_id, a.version, coalesce(g.managers,'{}'::uuid[])
FROM grouped g LEFT JOIN __nowui_appointment a
    ON a.id=g.id AND a.started_at<=statement_timestamp() AND a.ended_at IS NULL
ORDER BY g.id
