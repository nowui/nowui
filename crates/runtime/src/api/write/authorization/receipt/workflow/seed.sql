-- 受信来源提供决定当时的资格与原序。历史票不冒充本安装已执行的业务更新。
WITH r AS (
  INSERT INTO __nowui_round(entry,instance,proposal)
  SELECT ($1::jsonb->'proposal'->>'entry')::uuid, ($1->'proposal'->>'instance')::uuid, $1->'proposal'
  RETURNING entry
), seats AS (
  INSERT INTO __nowui_seats(entry,position,assignment,seat,task)
  SELECT entry,n-1,v,(v->>'seat')::uuid,(v->>'task')::uuid
  FROM r, jsonb_array_elements($1->'seats') WITH ORDINALITY AS x(v,n) RETURNING position
), votes AS (
  INSERT INTO __nowui_votes(entry,position,seat,decision,vote)
  SELECT entry,n-1,(v->>'seat')::uuid,(v->>'id')::uuid,v
  FROM r, jsonb_array_elements($1->'votes') WITH ORDINALITY AS x(v,n) RETURNING position
)
SELECT (SELECT count(*) FROM seats)=jsonb_array_length($1->'seats')
   AND (SELECT count(*) FROM votes)=jsonb_array_length($1->'votes')
