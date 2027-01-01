SELECT m.generation,m.holder,m.until_at,m.failure,m.completed_at,
       m.consumer,m.purpose,m.destination,m.target,m.binding,m.version,
       e.generation AS effect
FROM __nowui_message m
JOIN __nowui_task t ON t.id=m.task
JOIN __nowui_task_record r ON r.task=m.task AND r.position=m.position
LEFT JOIN __nowui_message_effect e ON e.task=m.task AND e.item=m.item
    AND e.purpose=m.purpose AND e.target=m.target
WHERE m.consumer=$8 AND m.task=$1 AND m.position=$2 AND m.item=$3 AND r.audit=$4
  AND t.source_revision=$5 AND t.mapping_revision=$6 AND t.shard=$7
  AND r.item=m.item AND r.audit=m.audit AND r.reason IS NULL AND t.items[m.position]=m.item AND m.position<=t.through
