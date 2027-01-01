-- 先锁任务，再由宿主核每张原票与当前授权。续租只改变当前期限。
SELECT t.id,t.generation,t.through,t.until_at,t.allow_reject,
       t.items[t.through+1:t.through+t.segment]
FROM __nowui_task t JOIN __nowui_claim c
  ON c.task=t.id AND c.generation=t.generation AND c.holder=t.holder AND c.through=t.through
JOIN unnest($1::uuid[], $6::integer[]) AS b(id,n) ON b.id=t.id
WHERE least(t.segment,cardinality(t.items)-t.through)=b.n AND t.holder=$2 AND t.source_revision=$3
  AND t.mapping_revision=$4 AND t.shard=$5 AND NOT t.cancelled
ORDER BY t.id FOR UPDATE OF t
