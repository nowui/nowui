INSERT INTO __nowui_task(id,source_revision,mapping_revision,shard,due,items,segment,allow_reject)
SELECT r.id,r.source_revision,r.mapping_revision,r.shard,($2::timestamptz[])[s.pos::int],r.items,r.segment,r.allow_reject
FROM jsonb_array_elements($1) WITH ORDINALITY s(obj,pos)
CROSS JOIN LATERAL jsonb_to_record(s.obj) r(id uuid,source_revision uuid,mapping_revision uuid,shard int,items uuid[],segment int,allow_reject boolean)
ORDER BY r.id
