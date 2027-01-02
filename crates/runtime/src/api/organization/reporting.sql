-- 每个原项保留实际旧、新集合及其版本。建立审计留在原任职行，核对入口不读审计。
CREATE TABLE @schema.__nowui_appointment_audit (
    trace_id uuid NOT NULL,
    item_index smallint NOT NULL CHECK (item_index BETWEEN 0 AND 99),
    appointment_id uuid NOT NULL REFERENCES @schema.__nowui_appointment(id),
    previous_version bigint NOT NULL CHECK (previous_version > 0),
    next_version bigint NOT NULL,
    previous_managers uuid[] NOT NULL,
    next_managers uuid[] NOT NULL,
    ended_at timestamptz CHECK (ended_at IS NULL OR
        (cardinality(previous_managers)=0 AND cardinality(next_managers)=0)),
    subject_id uuid NOT NULL,
    acting_id uuid REFERENCES @schema.__nowui_appointment(id),
    revision uuid NOT NULL,
    path_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    application_id uuid NOT NULL,
    domain_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    build_id text NOT NULL CHECK (build_id ~ '^[0-9a-f]{64}$'),
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (trace_id,item_index),
    UNIQUE (trace_id,appointment_id),
    CHECK (next_version=previous_version+(previous_managers<>next_managers)::int),
    CHECK (NOT ('00000000-0000-0000-0000-000000000000'::uuid = ANY(ARRAY[
        trace_id,subject_id,revision,path_id,environment_id,application_id,domain_id,operation_id])))
);
REVOKE ALL ON @schema.__nowui_appointment_audit FROM PUBLIC, @writer;

-- 任职行是共同锚点，包括空集合与本次操作者任职。所有应用按同一物理键顺序取锁。
CREATE FUNCTION @schema.__nowui_lock_appointments(
    g uuid, e uuid, nodes uuid[], actor uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $locks$
DECLARE
    locked bigint;
    keys uuid[] := nodes;
BEGIN
    IF g IS DISTINCT FROM '@graph'::uuid OR e IS DISTINCT FROM '@epoch'::uuid
       OR (cardinality(nodes) BETWEEN 1 AND 4096) IS NOT TRUE
       OR array_ndims(nodes)<>1 OR array_lower(nodes,1)<>1 THEN
        RAISE EXCEPTION 'invalid appointment scope' USING ERRCODE='NU001';
    END IF;
    IF actor IS NOT NULL AND NOT actor=ANY(nodes) THEN
        keys := array_append(keys,actor);
    END IF;
    LOCK TABLE @schema.__nowui_appointment_audit IN ACCESS SHARE MODE;
    PERFORM a.id FROM @schema.__nowui_appointment a
        WHERE a.id=ANY(keys) ORDER BY a.id FOR UPDATE;
    GET DIAGNOSTICS locked = ROW_COUNT;
    RETURN locked=cardinality(keys) AND NOT EXISTS (
        SELECT FROM @schema.__nowui_appointment a WHERE a.id=ANY(keys)
            AND (a.started_at>clock_timestamp() OR a.ended_at IS NOT NULL)
    );
END; $locks$;
REVOKE ALL ON FUNCTION @schema.__nowui_lock_appointments FROM PUBLIC, @writer;
GRANT EXECUTE ON FUNCTION @schema.__nowui_lock_appointments TO @writer;

CREATE FUNCTION @schema.__nowui_change_reporting(
    g uuid, e uuid, nodes uuid[], versions bigint[], sources uuid[],
    positions smallint[], managers uuid[], paths uuid[], trace uuid, subject uuid, actor uuid,
    rev uuid, env uuid, app uuid, domain_key uuid, operation uuid, build text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $report$
DECLARE
    total bigint;
    valid boolean;
BEGIN
    IF (cardinality(sources) BETWEEN 1 AND 100) IS NOT TRUE
       OR array_ndims(sources)<>1 OR array_lower(sources,1)<>1
       OR array_dims(paths) IS DISTINCT FROM array_dims(sources)
       OR array_dims(versions) IS DISTINCT FROM array_dims(nodes)
       OR (cardinality(positions) BETWEEN 0 AND 4096) IS NOT TRUE
       OR managers IS NULL OR array_dims(managers) IS DISTINCT FROM array_dims(positions)
       OR (cardinality(positions)>0 AND (array_ndims(positions)<>1 OR array_lower(positions,1)<>1))
       OR EXISTS (SELECT FROM unnest(positions) AS p(i)
                  WHERE p.i IS NULL OR p.i<0 OR p.i>=cardinality(sources)) THEN
        RAISE EXCEPTION 'invalid reporting batch' USING ERRCODE='NU001';
    END IF;
    -- 写函数独立核同一组锁及版本，不接受调用方声明已持锁。
    IF NOT @schema.__nowui_lock_appointments(g,e,nodes,actor)
       OR (SELECT count(*) FROM unnest(nodes,versions) AS n(id,v)
           JOIN @schema.__nowui_appointment a ON a.id=n.id AND a.version=n.v)<>cardinality(nodes)
       OR NOT (sources <@ nodes) OR NOT (managers <@ nodes) THEN
        RAISE EXCEPTION 'invalid reporting scope' USING ERRCODE='NU001';
    END IF;
    -- 先对整个旧范围截断，再做任何按组聚合。旧目标也必须已保护。
    WITH old_edges AS MATERIALIZED (
        SELECT appointment_id,manager_id FROM @schema.__nowui_reporting
        WHERE appointment_id=ANY(nodes) LIMIT 4097
    ), covered AS (
        SELECT count(*)<=4096 AND count(n.id)=count(*) AS ok
        FROM old_edges r LEFT JOIN unnest(nodes) n(id) ON n.id=r.manager_id
    ), previous AS (
        SELECT appointment_id,array_agg(manager_id ORDER BY manager_id) AS members
        FROM old_edges WHERE appointment_id=ANY(sources) GROUP BY appointment_id
    ), wanted AS (
        SELECT t.i,array_agg(t.manager ORDER BY t.manager) AS members
        FROM unnest(positions,managers) AS t(i,manager) GROUP BY t.i
    ), edits AS (
        SELECT s.pos-1 AS idx,s.id,s.path,a.version,
               coalesce(p.members,'{}'::uuid[]) AS before_ids,
               coalesce(w.members,'{}'::uuid[]) AS after_ids
        FROM unnest(sources,paths) WITH ORDINALITY AS s(id,path,pos)
        JOIN @schema.__nowui_appointment a ON a.id=s.id
        LEFT JOIN previous p ON p.appointment_id=s.id
        LEFT JOIN wanted w ON w.i=s.pos-1
    )
    INSERT INTO @schema.__nowui_appointment_audit (
        trace_id,item_index,appointment_id,previous_version,next_version,previous_managers,next_managers,
        subject_id,acting_id,revision,path_id,environment_id,application_id,domain_id,operation_id,build_id)
    SELECT trace,idx,id,version,version+(before_ids<>after_ids)::int,before_ids,after_ids,
           subject,actor,rev,path,env,app,domain_key,operation,build FROM edits WHERE (SELECT ok FROM covered);
    GET DIAGNOSTICS total = ROW_COUNT;
    IF total<>cardinality(sources) THEN RAISE EXCEPTION 'invalid previous graph' USING ERRCODE='NU001'; END IF;

    DELETE FROM @schema.__nowui_reporting r USING @schema.__nowui_appointment_audit x
    WHERE x.trace_id=trace AND r.appointment_id=x.appointment_id AND NOT r.manager_id=ANY(x.next_managers);
    INSERT INTO @schema.__nowui_reporting(appointment_id,manager_id)
    SELECT x.appointment_id,t.id FROM @schema.__nowui_appointment_audit x,
        LATERAL unnest(x.next_managers) AS t(id)
    WHERE x.trace_id=trace AND NOT t.id=ANY(x.previous_managers);
    UPDATE @schema.__nowui_appointment a SET version=x.next_version
    FROM @schema.__nowui_appointment_audit x
    WHERE x.trace_id=trace AND x.appointment_id=a.id AND x.previous_version<>x.next_version;

    -- Rust 交来的完成顺序仅作检验依据，逐条核实库内最终边。缺目标、成环或超限都整批回滚。
    WITH ranks AS MATERIALIZED (SELECT * FROM unnest(nodes) WITH ORDINALITY AS n(id,pos)),
    edges AS MATERIALIZED (
        SELECT appointment_id,manager_id FROM @schema.__nowui_reporting
        WHERE appointment_id=ANY(nodes) LIMIT 4097
    ), actual AS (
        SELECT appointment_id,array_agg(manager_id ORDER BY manager_id) AS members
        FROM edges GROUP BY appointment_id
    )
    SELECT count(*)<=4096 AND count(*) FILTER (WHERE m.pos<s.pos)=count(*)
        AND NOT EXISTS (
            SELECT FROM @schema.__nowui_appointment_audit x
            LEFT JOIN @schema.__nowui_appointment a ON a.id=x.appointment_id
            LEFT JOIN actual b ON b.appointment_id=x.appointment_id
            WHERE x.trace_id=trace AND (x.next_version IS DISTINCT FROM a.version
                OR x.next_managers<>coalesce(b.members,'{}'::uuid[]))
        ) INTO valid
    FROM edges r LEFT JOIN ranks s ON s.id=r.appointment_id LEFT JOIN ranks m ON m.id=r.manager_id;
    IF NOT valid THEN RAISE EXCEPTION 'invalid final graph' USING ERRCODE='NU001'; END IF;
    RETURN total;
END; $report$;
REVOKE ALL ON FUNCTION @schema.__nowui_change_reporting FROM PUBLIC, @writer;
GRANT EXECUTE ON FUNCTION @schema.__nowui_change_reporting TO @writer;
