-- 整批共用一次快照。先对可达的边取上限加一，超限由执行端整批拒绝。
WITH links AS (
    SELECT appointment_id, manager_id FROM __nowui_reporting
    WHERE appointment_id=ANY($1::uuid[]) LIMIT $3
), grouped AS (
    SELECT appointment_id, array_agg(manager_id ORDER BY manager_id) AS managers
    FROM links GROUP BY appointment_id
)
SELECT a.id, a.person_id, a.unit_id, a.post_id, a.started_at, a.ended_at,
       a.version, coalesce(g.managers, '{}'::uuid[])
FROM unnest($1::uuid[]) WITH ORDINALITY AS i(id,pos)
LEFT JOIN __nowui_appointment a ON a.id=i.id
LEFT JOIN grouped g ON g.appointment_id=a.id
WHERE $2::uuid IS NULL OR EXISTS (
    SELECT FROM __nowui_appointment acting
    WHERE acting.id=$2 AND acting.started_at<=statement_timestamp() AND acting.ended_at IS NULL)
ORDER BY i.pos
