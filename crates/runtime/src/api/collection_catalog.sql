-- 同一 schema 的真实表、函数和触发器。修订变化后，即使恢复旧正文也不能证明期间没有漏记。
WITH scope AS (
    SELECT c.oid, c.relname, c.relowner, c.relacl, n.nspowner,
           c.xmin::text AS revision, c.relfilenode, c.relhastriggers
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relname IN ($2, $3, '__nowui_collection_version', '__nowui_build')
), guard AS (
    SELECT p.oid, p.xmin::text AS revision, p.proowner, p.proacl,
           p.proowner = n.nspowner AND p.prosecdef
           AND NOT has_function_privilege($1::name, p.oid, 'EXECUTE')
           AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner)
               AS trusted,
           encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex') AS digest
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = current_schema() AND p.proname = $4
      AND p.pronargs = 0 AND p.prorettype = 'trigger'::regtype AND p.prokind = 'f'
), version_lock AS (
    SELECT p.oid, p.xmin::text AS revision, p.proowner, p.proacl,
           p.proowner = n.nspowner AND p.prosecdef AND p.provolatile = 'v' AND p.proisstrict
           AND p.proacl IS NOT NULL AND has_function_privilege($1::name, p.oid, 'EXECUTE')
           AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) a
               WHERE a.grantee <> p.proowner AND (a.is_grantable OR
                   a.grantee <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1)))
               AS trusted,
           encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex') AS digest
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON p.pronamespace = n.oid
    WHERE n.nspname = current_schema() AND p.proname = $7
      AND p.pronargs = 1 AND p.proargtypes[0] = 'uuid'::regtype
      AND p.prorettype = 'bigint'::regtype AND p.proretset AND p.prokind = 'f'
), hooks AS (
    SELECT t.oid, t.xmin::text AS revision, t.tgrelid, t.tgname, t.tgenabled, t.tgfoid
    FROM pg_catalog.pg_trigger t JOIN scope s ON s.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND s.relname IN ($2, $3)
)
SELECT jsonb_build_object(
    'internal', (SELECT jsonb_agg(jsonb_build_array(oid, revision, relfilenode) ORDER BY oid)
                 FROM scope WHERE relname NOT IN ($2, $3)),
    'function', (SELECT to_jsonb(g) FROM guard g),
    'triggers', (SELECT jsonb_agg(h ORDER BY h.oid) FROM hooks h),
    'enabled', (SELECT count(*) = 8 AND bool_and(h.tgenabled = 'A' AND h.tgfoid = (SELECT oid FROM guard))
                FROM hooks h) AND NOT EXISTS (SELECT FROM scope
                WHERE relname NOT IN ($2, $3) AND relhastriggers),
    'permissions', NOT has_schema_privilege($1::name, current_schema(), 'CREATE')
        AND (SELECT count(*) = 4 AND bool_and(
            s.relowner = s.nspowner AND NOT pg_has_role($1::name, s.relowner, 'MEMBER')
            AND has_table_privilege($1::name, s.oid, 'SELECT')
            AND NOT has_table_privilege($1::name, s.oid, 'INSERT, UPDATE, TRUNCATE, TRIGGER')
            AND has_table_privilege($1::name, s.oid, 'DELETE') = (s.relname = $2)
            AND (s.relname = $2 OR has_table_privilege($1::name, s.oid, 'MAINTAIN'))
            AND NOT EXISTS (
                SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid = s.oid
                  AND a.attnum > 0 AND NOT a.attisdropped
                  AND (has_column_privilege($1::name, s.oid, a.attnum, 'UPDATE')
                      <> (s.relname = $3 AND a.attname = $5)
                      OR has_column_privilege($1::name, s.oid, a.attnum, 'INSERT')
                      <> (s.relname = $2 AND a.attname::text = ANY($6::text[]))
                      OR EXISTS (SELECT FROM aclexplode(a.attacl) x
                          WHERE x.grantee <> s.relowner AND NOT (
                              x.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1)
                              AND ((s.relname = $3 AND a.attname = $5 AND x.privilege_type = 'UPDATE')
                                OR (s.relname = $2 AND a.attname::text = ANY($6::text[])
                                    AND x.privilege_type = 'INSERT'))
                              AND NOT x.is_grantable))))
            AND NOT EXISTS (SELECT FROM aclexplode(s.relacl) a
                WHERE a.grantee NOT IN (s.relowner, (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1)))
        ) FROM scope s))
    || CASE WHEN cardinality($6::text[]) > 0
        THEN jsonb_build_object('versionLock', (SELECT to_jsonb(v) FROM version_lock v))
        ELSE '{}'::jsonb END
