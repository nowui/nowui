-- 任务行已由本事务锁定。按数据库原数组逐项比对，闭区间位置从 1 开始。
WITH written AS (
    INSERT INTO __nowui_task_record(task,position,item,reason,audit)
    SELECT t.id,t.through+i.n::int,i.item,i.reason,$4
    FROM __nowui_task t
    CROSS JOIN unnest($2::uuid[],$3::int[]) WITH ORDINALITY i(item,reason,n)
    WHERE t.id=$1 AND t.items[t.through+i.n::int]=i.item
      AND (t.allow_reject OR i.reason IS NULL)
    RETURNING position
)
INSERT INTO __nowui_task_audit(audit,task,holder,generation,starts,ends)
SELECT $4,$1,$5,$6,min(position),max(position) FROM written
HAVING count(*)=cardinality($2)
