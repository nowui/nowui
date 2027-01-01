SELECT items[through+1:through+segment] FROM __nowui_task
WHERE id=$1 AND source_revision=$2 AND mapping_revision=$3 AND shard=$4
  AND holder=$5 AND generation=$6 AND through=$7 AND until_at=$8
  AND allow_reject=$9 AND NOT cancelled
