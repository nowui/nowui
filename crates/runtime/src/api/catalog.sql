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
            -- 普通独立所有者按列号和数据库保存的表达式比较，改名不会改变检查条件。
            CASE WHEN $3::boolean AND c.contype IN ('c','n')
                 THEN jsonb_build_array(c.conbin::text, c.connoinherit)::text
                 ELSE regexp_replace(pg_get_constraintdef(c.oid), ' NOT VALID$', '') END) AS rule
    FROM pg_catalog.pg_constraint c JOIN scope s ON s.oid = c.conrelid
), rules AS (
    SELECT conrelid, jsonb_object_agg(contype, definitions) AS facts,
           bool_and(valid) AS validated
    FROM (SELECT conrelid, contype, jsonb_agg(rule ORDER BY rule) AS definitions,
                 bool_and(convalidated) AS valid
          FROM constraints GROUP BY conrelid, contype) grouped
    GROUP BY conrelid
), index_definitions AS (
    SELECT i.indrelid, i.indisunique, i.indpred IS NOT NULL AS partial, predicate.null_column,
        i.indnatts > i.indnkeyatts AS has_include,
        -- 保留会影响写入的全部定义，包括计划外的唯一、表达式、部分或失效索引。
        i.indisunique OR i.indisexclusion OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
            OR NOT (i.indisvalid AND i.indisready AND i.indislive) AS affects_writes,
        jsonb_build_array(i.indisprimary, i.indisunique, i.indnullsnotdistinct, i.indimmediate,
            i.indisvalid, i.indisready, i.indislive, i.indnkeyatts, i.indkey,
            i.indcollation, i.indclass, i.indoption, pg_get_expr(i.indpred,i.indrelid),
            pg_get_expr(i.indexprs,i.indrelid)) AS rule,
        CASE WHEN NOT i.indisprimary AND NOT i.indisexclusion
            AND i.indisvalid AND i.indisready AND i.indislive
            AND i.indexprs IS NULL AND NOT i.indnullsnotdistinct
            AND am.amname = 'btree' AND parts.supported
            AND (NOT i.indisunique OR (i.indimmediate AND (
                predicate.null_column IS NOT NULL OR (
                    i.indpred IS NULL AND u.conenforced AND u.convalidated
                    AND NOT u.condeferrable AND NOT u.condeferred AND u.conparentid = 0
                    AND u.conkey = parts.positions))))
            THEN parts.names END AS members
    FROM pg_catalog.pg_index i
    JOIN scope s ON s.oid = i.indrelid
    JOIN pg_catalog.pg_class ix ON ix.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = ix.relam
    LEFT JOIN pg_catalog.pg_constraint u ON u.conrelid = i.indrelid
        AND u.conindid = i.indexrelid AND u.contype = 'u'
    -- pg_index 的向量从 0 开始。只取键列，INCLUDE 列不参与组合或唯一性。
    CROSS JOIN LATERAL (
        SELECT array_agg(a.attname::text ORDER BY k.pos) AS names,
            array_agg(a.attnum ORDER BY k.pos) AS positions,
            count(DISTINCT a.attnum) = i.indnkeyatts AND bool_and(
                a.attnotnull AND a.attcollation = i.indcollation[k.pos]
                AND i.indoption[k.pos] = 0 AND op.opcdefault
                AND op.opcnamespace = 'pg_catalog'::regnamespace
                AND op.opcmethod = ix.relam AND op.opcintype = a.atttypid
            ) AS supported
        FROM generate_series(0, i.indnkeyatts - 1) k(pos)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid
            AND a.attnum = i.indkey[k.pos] AND a.attnum > 0 AND NOT a.attisdropped
        JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[k.pos]
    ) parts
    -- 仅接受对本表一个可空列的完整 IS NULL 判断。先核实索引对列号的真实依赖，
    -- 再由 PostgreSQL 引用该列并逐字核对完整反解式，排除同名、取反或附加条件。
    LEFT JOIN LATERAL (
        SELECT a.attname AS null_column
        FROM pg_catalog.pg_depend d
        JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
        WHERE i.indisunique AND i.indpred IS NOT NULL AND u.oid IS NULL
            AND d.classid = 'pg_catalog.pg_class'::regclass
            AND d.objid = i.indexrelid AND d.objsubid = 0
            AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = i.indrelid
            AND a.attnum > 0 AND NOT a.attisdropped AND NOT a.attnotnull
            AND pg_get_expr(i.indpred, i.indrelid, false) COLLATE "C"
                = format('(%I IS NULL)', a.attname)
    ) predicate ON true
), indexes AS (
    SELECT indrelid,
        jsonb_agg(rule ORDER BY rule) FILTER (WHERE affects_writes) AS facts,
        jsonb_agg(members ORDER BY members)
            FILTER (WHERE members IS NOT NULL AND NOT partial AND indisunique) AS unique_keys,
        jsonb_agg(members ORDER BY members)
            FILTER (WHERE members IS NOT NULL AND NOT partial AND NOT indisunique) AS index_keys,
        -- 声明只覆盖每组一份直接键索引。重复、附带列和无法映射的普通索引仍有成本。
        count(*) FILTER (WHERE NOT affects_writes) >
            count(DISTINCT members) FILTER (WHERE NOT affects_writes AND NOT has_include)
            AS extra_index,
        jsonb_agg(jsonb_build_object('fields', members, 'nullColumn', null_column)
            ORDER BY members, null_column)
            FILTER (WHERE members IS NOT NULL AND partial AND null_column IS NOT NULL) AS partial_unique_keys
    FROM index_definitions GROUP BY indrelid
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
    -- 最后一个子表移除后 relhassubclass 可能仍为真，覆盖范围按实际继承边判断。
    'partition', s.relispartition OR EXISTS (
        SELECT FROM pg_catalog.pg_inherits WHERE inhrelid=s.oid OR inhparent=s.oid),
    'policies', s.relrowsecurity OR s.relforcerowsecurity OR s.relhasrules,
    'permissions', jsonb_build_array(
        s.relowner, has_table_privilege($2::name,s.oid,'SELECT'), has_table_privilege($2::name,s.oid,'UPDATE'),
        coalesce(s.relacl, acldefault('r',s.relowner))),
    'columns', a.facts, 'constraints', r.facts, 'validated', r.validated,
    'triggerRevisions', (SELECT jsonb_agg(revision ORDER BY oid)
        FROM triggers t WHERE t.tgrelid = s.oid),
    'uniqueKeys', coalesce(i.unique_keys, '[]'::jsonb),
    'indexKeys', coalesce(i.index_keys, '[]'::jsonb),
    'partialUniqueKeys', coalesce(i.partial_unique_keys, '[]'::jsonb),
    'indexes', i.facts, 'triggers', (SELECT jsonb_agg(rule ORDER BY rule)
        FROM triggers t WHERE t.tgrelid = s.oid))
    || CASE WHEN i.extra_index THEN '{"extraIndex":true}'::jsonb ELSE '{}'::jsonb END,
    s.relfilenode
FROM scope s
LEFT JOIN columns a ON a.attrelid = s.oid
LEFT JOIN rules r ON r.conrelid = s.oid
LEFT JOIN indexes i ON i.indrelid = s.oid
