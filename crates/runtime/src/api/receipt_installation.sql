-- 仅在独立所有者建表事务内取得原件，迁移时须与独立保存的原件相等。
WITH relations AS (
    SELECT c.oid, c.relname, pg_relation_filenode(c.oid) AS storage,
           c.relowner = n.nspowner AND c.relkind='r' AND c.relpersistence='p'
           AND NOT (c.relispartition OR c.relrowsecurity OR c.relforcerowsecurity
                    OR c.relhasrules OR c.relhastriggers)
           AND NOT EXISTS (SELECT FROM pg_inherits WHERE inhrelid=c.oid OR inhparent=c.oid)
           AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) a WHERE a.grantee<>n.nspowner)
           AND NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid
                           AND (a.attisdropped OR a.attacl IS NOT NULL))
           AND NOT EXISTS (SELECT FROM pg_index i WHERE i.indrelid=c.oid AND
                           NOT (i.indisvalid AND i.indisready AND i.indislive))
           AS valid
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.oid=current_schema()::regnamespace AND n.nspowner=current_user::regrole
      AND c.relname IN ('__nowui_receipt_origin','__nowui_receipts')
), routine AS (
    SELECT p.oid, p.xmin::text AS revision, pg_get_functiondef(p.oid) AS definition,
           p.proacl, p.proowner=n.nspowner AND p.prosecdef
           AND p.proconfig IS NOT NULL
           AND p.proacl IS NOT NULL AND has_function_privilege($1::name,p.oid,'EXECUTE')
           AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) a WHERE a.grantee<>n.nspowner
                           AND (a.grantee<>(SELECT oid FROM pg_roles WHERE rolname=$1::name) OR a.is_grantable))
           AS valid
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.oid=current_schema()::regnamespace AND p.proname='__nowui_receipt'
)
SELECT jsonb_build_array(
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY oid) FROM relations r),
    (SELECT to_jsonb(f) FROM routine f),
    (SELECT jsonb_build_array(o.xmin::text,o.epoch,o.relation,o.storage)
        FROM ONLY __nowui_receipt_origin o),
    (SELECT jsonb_agg(jsonb_build_array(i.indexrelid,pg_get_indexdef(i.indexrelid)) ORDER BY i.indexrelid)
     FROM pg_index i JOIN relations r ON r.oid=i.indrelid))
WHERE (SELECT count(*)=2 AND bool_and(valid) FROM relations)
  AND (SELECT valid FROM routine)
