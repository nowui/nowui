-- 终止不隐式改派。写汇报关系也必须先锁定每个端点，锁后新语句核实入边和出边。
CREATE FUNCTION @schema.__nowui_end_appointments(
    g uuid, e uuid, ids uuid[], people uuid[], units uuid[], posts uuid[],
    paths uuid[], trace uuid, subject uuid, actor uuid, rev uuid, env uuid, app uuid,
    domain_key uuid, operation uuid, build text, versions bigint[]
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $end$
DECLARE
    total bigint;
    finished timestamptz;
BEGIN
    IF (cardinality(ids) BETWEEN 1 AND 100) IS NOT TRUE
       OR array_dims(versions) IS DISTINCT FROM array_dims(ids)
       OR array_dims(people) IS DISTINCT FROM array_dims(ids)
       OR array_dims(units) IS DISTINCT FROM array_dims(ids)
       OR array_dims(posts) IS DISTINCT FROM array_dims(ids)
       OR array_dims(paths) IS DISTINCT FROM array_dims(ids) THEN
        RAISE EXCEPTION 'invalid end batch' USING ERRCODE='NU001';
    END IF;
    IF NOT @schema.__nowui_lock_appointments(g,e,ids,actor) THEN RETURN 0; END IF;
    IF EXISTS (SELECT FROM @schema.__nowui_reporting WHERE appointment_id=ANY(ids))
       OR EXISTS (SELECT FROM @schema.__nowui_reporting WHERE manager_id=ANY(ids)) THEN
        RETURN 0;
    END IF;
    finished := clock_timestamp();
    -- 先核全批原归属与版本，再保留同一次终止的实际时间和原项依据。
    WITH requested AS (
        SELECT * FROM unnest(ids,versions,people,units,posts,paths) WITH ORDINALITY
            AS t(id,v,person,unit,post,path,pos)
    ), matched AS MATERIALIZED (
        SELECT r.* FROM requested r JOIN @schema.__nowui_appointment a
            ON a.id=r.id AND a.version=r.v AND a.person_id=r.person
            AND a.unit_id=r.unit AND a.post_id=r.post AND a.ended_at IS NULL
    ), ended AS (
        UPDATE @schema.__nowui_appointment a SET ended_at=finished
        FROM matched m WHERE a.id=m.id AND (SELECT count(*) FROM matched)=cardinality(ids)
        RETURNING a.id,a.version,a.ended_at,m.path,m.pos
    )
    INSERT INTO @schema.__nowui_appointment_audit (
        trace_id,item_index,appointment_id,previous_version,next_version,previous_managers,next_managers,
        ended_at,subject_id,acting_id,revision,path_id,environment_id,application_id,domain_id,operation_id,build_id)
    SELECT trace,pos-1,id,version,version,'{}'::uuid[],'{}'::uuid[],
           ended_at,subject,actor,rev,path,env,app,domain_key,operation,build FROM ended;
    GET DIAGNOSTICS total = ROW_COUNT;
    IF total<>0 AND total<>cardinality(ids) THEN
        RAISE EXCEPTION 'incomplete termination' USING ERRCODE='NU001';
    END IF;
    RETURN total;
END; $end$;
REVOKE ALL ON FUNCTION @schema.__nowui_end_appointments FROM PUBLIC, @writer;
GRANT EXECUTE ON FUNCTION @schema.__nowui_end_appointments TO @writer;
