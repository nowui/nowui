-- 只查计划指定的关系。对象按 OID 关联，约束和触发器按执行语义比较。
WITH scope AS (
    SELECT c.* FROM pg_catalog.pg_class c
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relname = ANY($1::text[])
), columns AS (
    SELECT a.attrelid, jsonb_object_agg(a.attname, jsonb_build_object(
        'position', a.attnum, 'type', format_type(a.atttypid, a.atttypmod),
        'required', a.attnotnull, 'collation', a.attcollation, 'generated', a.attgenerated,
        'identity', a.attidentity, 'default', pg_get_expr(d.adbin, d.adrelid),
        'permissions', a.attacl)) AS facts
    FROM pg_catalog.pg_attribute a
    JOIN scope s ON s.oid = a.attrelid
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped GROUP BY a.attrelid
), constraints AS (
    SELECT c.conrelid, c.contype, c.convalidated,
        jsonb_build_array(c.conkey, c.confrelid, c.confkey, c.conenforced,
            c.condeferrable, c.condeferred, c.conparentid, c.conpfeqop,
            regexp_replace(pg_get_constraintdef(c.oid), ' NOT VALID$', '')) AS rule
    FROM pg_catalog.pg_constraint c JOIN scope s ON s.oid = c.conrelid
), rules AS (
    SELECT conrelid, jsonb_object_agg(contype, definitions) AS facts,
           bool_and(valid) AS validated
    FROM (SELECT conrelid, contype, jsonb_agg(rule ORDER BY rule) AS definitions,
                 bool_and(convalidated) AS valid
          FROM constraints GROUP BY conrelid, contype) grouped
    GROUP BY conrelid
), indexes AS (
    SELECT i.indrelid, jsonb_agg(jsonb_build_array(
        i.indisprimary, i.indisunique, i.indnullsnotdistinct, i.indimmediate,
        i.indisvalid, i.indisready, i.indislive, i.indnkeyatts, i.indkey,
        i.indcollation, i.indclass, i.indoption, pg_get_expr(i.indpred,i.indrelid),
        pg_get_expr(i.indexprs,i.indrelid)) ORDER BY i.indexrelid) AS facts
    FROM pg_catalog.pg_index i JOIN scope s ON s.oid = i.indrelid
    -- 普通非唯一的简单索引只影响成本。表达式、部分索引和失效索引需要复查。
    WHERE i.indisunique OR i.indisexclusion OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
       OR NOT (i.indisvalid AND i.indisready AND i.indislive)
    GROUP BY i.indrelid
), triggers AS (
    SELECT t.tgrelid, t.oid, t.xmin::text AS revision, jsonb_build_array(
        t.tgisinternal, t.tgenabled, t.tgtype, t.tgconstrrelid, t.tgattr, t.tgqual::text,
        t.tgdeferrable, t.tginitdeferred, c.conkey, c.confkey,
        p.oid, p.pronamespace, p.prosecdef, p.provolatile, CASE WHEN p.pronamespace = 'pg_catalog'::regnamespace THEN p.prosrc END) AS rule
    FROM pg_catalog.pg_trigger t JOIN scope s ON s.oid = t.tgrelid
    LEFT JOIN pg_catalog.pg_constraint c ON c.oid = t.tgconstraint
    JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
)
SELECT s.relname::text, jsonb_build_object(
    'oid', s.oid, 'kind', s.relkind, 'persistence', s.relpersistence,
    'partition', s.relispartition OR s.relhassubclass OR EXISTS (
        SELECT FROM pg_catalog.pg_inherits WHERE inhrelid=s.oid OR inhparent=s.oid),
    'policies', s.relrowsecurity OR s.relforcerowsecurity OR s.relhasrules,
    'permissions', jsonb_build_array(
        s.relowner, has_table_privilege(s.oid,'SELECT'), has_table_privilege(s.oid,'UPDATE'),
        coalesce(s.relacl, acldefault('r',s.relowner))),
    'columns', a.facts, 'constraints', r.facts, 'validated', r.validated,
    'triggerRevisions', (SELECT jsonb_agg(revision ORDER BY oid)
        FROM triggers t WHERE t.tgrelid = s.oid),
    'indexes', i.facts, 'triggers', (SELECT jsonb_agg(rule ORDER BY rule)
        FROM triggers t WHERE t.tgrelid = s.oid))
FROM scope s
LEFT JOIN columns a ON a.attrelid = s.oid
LEFT JOIN rules r ON r.conrelid = s.oid
LEFT JOIN indexes i ON i.indrelid = s.oid
