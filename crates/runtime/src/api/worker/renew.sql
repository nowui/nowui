WITH input AS (
    SELECT * FROM unnest($1::uuid[],$2::bigint[],$3::integer[],$4::timestamptz[])
        WITH ORDINALITY AS i(id,generation,through,until_at,pos)
)
UPDATE __nowui_task t SET until_at=clock_timestamp()+$9::integer * interval '1 millisecond'
FROM input i WHERE t.id=i.id AND t.generation=i.generation AND t.through=i.through
    AND t.until_at=i.until_at AND t.holder=$5 AND NOT t.cancelled
    AND t.source_revision=$6 AND t.mapping_revision=$7 AND t.shard=$8
    AND t.until_at>clock_timestamp()
    AND t.until_at<clock_timestamp()+$9::integer * interval '1 millisecond'
RETURNING i.pos,t.until_at,t.allow_reject,t.items[t.through+1:t.through+t.segment]
