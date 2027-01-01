UPDATE __nowui_task
SET through=through+$10,
    holder=CASE WHEN through+$10<cardinality(items) THEN holder END,
    until_at=CASE WHEN through+$10<cardinality(items) THEN until_at END
WHERE id=$1 AND source_revision=$2 AND mapping_revision=$3 AND shard=$4
  AND holder=$5 AND generation=$6 AND through=$7 AND until_at=$8
  AND allow_reject=$9 AND NOT cancelled AND until_at>clock_timestamp()
  AND least(segment,cardinality(items)-through)=$10
RETURNING through,items[through+1:through+segment]
