-- 已在同一事务中锁定并核对原记录、路径和租约。只有本地效果成功才可标记完成。
WITH finished AS (
    UPDATE __nowui_message
    SET holder=NULL,until_at=NULL,failure=$6,
        completed_at=CASE WHEN $6::integer IS NULL THEN clock_timestamp() END
    WHERE consumer=$7 AND task=$1 AND position=$2 AND holder=$3 AND generation=$4
      AND until_at=$5 AND until_at>clock_timestamp() AND failure IS NULL AND completed_at IS NULL
    RETURNING task,item,purpose,target,generation
), recorded AS (
    INSERT INTO __nowui_message_effect(task,item,purpose,target,generation)
    SELECT task,item,purpose,target,generation FROM finished WHERE $6::integer IS NULL
    RETURNING 1
)
SELECT (SELECT count(*) FROM finished)=1 AND
       (SELECT count(*) FROM recorded)=CASE WHEN $6::integer IS NULL THEN 1 ELSE 0 END
