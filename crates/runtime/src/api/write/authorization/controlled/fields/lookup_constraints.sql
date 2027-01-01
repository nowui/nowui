SELECT a.attname::text, jsonb_build_array(i.indexrelid,c.oid)
FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
JOIN pg_catalog.pg_constraint c ON c.conindid=i.indexrelid AND c.conrelid=i.indrelid
JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
JOIN pg_catalog.pg_class ix ON ix.oid=i.indexrelid
JOIN pg_catalog.pg_am am ON am.oid=ix.relam
JOIN pg_catalog.pg_opclass op ON op.oid=i.indclass[0]
WHERE t.relnamespace=current_schema()::regnamespace AND t.relname=$1::text AND i.indisunique AND NOT i.indisprimary
 AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
 AND NOT i.indnullsnotdistinct AND NOT i.indisexclusion
 AND i.indnatts=1 AND i.indnkeyatts=1 AND i.indpred IS NULL AND i.indexprs IS NULL
 AND i.indoption[0]=0 AND i.indcollation[0]=0 AND am.amname='btree'
 AND op.opcdefault AND op.opcintype='bytea'::regtype AND op.opcmethod=ix.relam
 AND op.opcnamespace='pg_catalog'::regnamespace AND a.atttypid='bytea'::regtype
 AND a.attnum>0 AND NOT a.attisdropped AND c.contype='u' AND c.conenforced
 AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred AND c.conparentid=0
 AND c.conkey=ARRAY[a.attnum] ORDER BY a.attname;
