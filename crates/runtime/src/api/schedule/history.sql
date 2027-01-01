-- 单一快照核原任务和到期点。序号 1 所属段的审计只在效果提交后存在。
SELECT s.through_us,s.contract,f.at_us,f.task,f.registered_at,a.started_at,
       (SELECT b.started_at FROM __nowui_start b WHERE b.task=f.task
        ORDER BY b.generation LIMIT 1) AS first_started_at,
       t.id IS NOT NULL AND t.source_revision=$4 AND t.mapping_revision=$5 AND t.shard=$6
       AND t.items=$7 AND t.segment=$8 AND t.allow_reject=$9
       AND extract(epoch FROM t.due)*1000000=f.at_us
       AND (t.through>0)=(a.audit IS NOT NULL) AS matches
FROM __nowui_schedule s LEFT JOIN LATERAL (
    SELECT at_us,task,registered_at FROM __nowui_trigger
    WHERE plan=s.plan AND revision=s.revision AND at_us>$3
    ORDER BY at_us LIMIT 100
) f ON true
LEFT JOIN __nowui_task t ON t.id=f.task
LEFT JOIN __nowui_task_audit a ON a.task=t.id AND a.starts=1
WHERE s.plan=$1 AND s.revision=$2 ORDER BY f.at_us
