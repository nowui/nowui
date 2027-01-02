-- 一个独立安装只承载一张关系图。永久身份不删除，人员、组织单元和岗位不换绑。
CREATE TABLE @schema.__nowui_appointment (
    id uuid PRIMARY KEY,
    person_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    post_id uuid NOT NULL,
    started_at timestamptz NOT NULL,
    ended_at timestamptz CHECK (ended_at IS NULL OR ended_at >= started_at),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    audit_trace uuid NOT NULL,
    audit_index smallint NOT NULL CHECK (audit_index BETWEEN 0 AND 99),
    audit_subject uuid NOT NULL,
    audit_appointment uuid REFERENCES @schema.__nowui_appointment(id),
    audit_revision uuid NOT NULL,
    audit_path uuid NOT NULL,
    audit_environment uuid NOT NULL,
    audit_application uuid NOT NULL,
    audit_domain uuid NOT NULL,
    audit_operation uuid NOT NULL,
    audit_build text NOT NULL CHECK (audit_build ~ '^[0-9a-f]{64}$'),
    UNIQUE (audit_trace, audit_index),
    CHECK (NOT ('00000000-0000-0000-0000-000000000000'::uuid = ANY(ARRAY[
        id,person_id,unit_id,post_id,audit_trace,audit_subject,audit_revision,
        audit_path,audit_environment,audit_application,audit_domain,audit_operation])))
);
CREATE TABLE @schema.__nowui_reporting (
    appointment_id uuid NOT NULL REFERENCES @schema.__nowui_appointment(id),
    manager_id uuid NOT NULL REFERENCES @schema.__nowui_appointment(id),
    PRIMARY KEY (appointment_id, manager_id),
    CHECK (appointment_id <> manager_id)
);
CREATE INDEX ON @schema.__nowui_reporting(manager_id, appointment_id);

-- 普通受信执行角色只能读核对所需列。建立只能调用下方的整批函数。
REVOKE ALL ON @schema.__nowui_appointment, @schema.__nowui_reporting FROM PUBLIC, @writer;
GRANT SELECT(id, person_id, unit_id, post_id, started_at, ended_at, version)
    ON @schema.__nowui_appointment TO @writer;
GRANT SELECT(appointment_id, manager_id) ON @schema.__nowui_reporting TO @writer;

CREATE FUNCTION @schema.__nowui_appoint(
    graph_id uuid, epoch uuid, ids uuid[], people uuid[], units uuid[], posts uuid[], paths uuid[],
    trace uuid, subject_id uuid, acting_id uuid, revision uuid,
    environment_id uuid, application_id uuid, domain_id uuid, operation_id uuid, build_id text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $appoint$
DECLARE
    total bigint;
    started timestamptz;
BEGIN
    IF graph_id IS DISTINCT FROM '@graph'::uuid OR epoch IS DISTINCT FROM '@epoch'::uuid
       OR (cardinality(ids) BETWEEN 1 AND 100) IS NOT TRUE
       OR array_ndims(ids) <> 1 OR array_lower(ids,1) <> 1
       OR array_dims(people) IS DISTINCT FROM array_dims(ids)
       OR array_dims(units) IS DISTINCT FROM array_dims(ids)
       OR array_dims(posts) IS DISTINCT FROM array_dims(ids)
       OR array_dims(paths) IS DISTINCT FROM array_dims(ids) THEN
        RAISE EXCEPTION 'invalid appointment batch' USING ERRCODE='NU001';
    END IF;
    IF acting_id IS NOT NULL THEN
        PERFORM 1 FROM @schema.__nowui_appointment a
            WHERE a.id=acting_id AND a.started_at<=clock_timestamp() AND a.ended_at IS NULL FOR SHARE;
        IF NOT FOUND THEN RETURN 0; END IF;
    END IF;
    started := clock_timestamp();
    INSERT INTO @schema.__nowui_appointment(
        id,person_id,unit_id,post_id,started_at,audit_trace,audit_index,audit_subject,
        audit_appointment,audit_revision,audit_path,audit_environment,audit_application,
        audit_domain,audit_operation,audit_build)
    SELECT i.id,i.person,i.unit,i.post,started,trace,i.pos-1,subject_id,acting_id,revision,
           i.path,environment_id,application_id,domain_id,operation_id,build_id
    FROM unnest(ids,people,units,posts,paths) WITH ORDINALITY AS i(id,person,unit,post,path,pos)
    ORDER BY i.id;
    GET DIAGNOSTICS total = ROW_COUNT;
    RETURN total;
END; $appoint$;
REVOKE ALL ON FUNCTION @schema.__nowui_appoint FROM PUBLIC, @writer;
GRANT EXECUTE ON FUNCTION @schema.__nowui_appoint TO @writer;
