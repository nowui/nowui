-- 一次仅领一条获准通道，按原登记顺序跳过正在处理的行。
WITH picked AS MATERIALIZED (
    SELECT m.task,m.position,r.audit
    FROM __nowui_message m
    JOIN __nowui_task t ON t.id=m.task
    JOIN __nowui_task_record r ON r.task=m.task AND r.position=m.position
    WHERE m.consumer=$7 AND t.source_revision=$1 AND t.mapping_revision=$2 AND t.shard=$3
      AND m.completed_at IS NULL AND m.failure IS NULL
      AND (m.until_at IS NULL OR m.until_at<=statement_timestamp())
      AND r.item=m.item AND r.audit=m.audit AND r.reason IS NULL AND t.items[m.position]=m.item
      AND m.position<=t.through
    ORDER BY m.registered_at,m.task,m.position LIMIT $4 FOR UPDATE OF m SKIP LOCKED
)
UPDATE __nowui_message m SET holder=$5,generation=m.generation+1,
       until_at=clock_timestamp()+$6::integer * interval '1 millisecond'
FROM picked p WHERE m.consumer=$7 AND m.task=p.task AND m.position=p.position
RETURNING m.task,m.position,m.item,p.audit,m.generation,m.until_at,
          m.consumer,m.purpose,m.destination,m.target,m.binding,m.version
