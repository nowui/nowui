-- 每个事件单独声明 transition tables。只按来源外键归组，不能拿另一角色代替。
DECLARE
    parents uuid[];
    touched bigint;
BEGIN
    IF TG_RELID NOT IN ({parent_table}::regclass, {child_table}::regclass) THEN
        RAISE EXCEPTION 'unexpected collection relation';
    END IF;
    IF TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'collection truncate forbidden';
    END IF;

    IF TG_TABLE_NAME = {parent_name} THEN
        IF TG_OP = 'UPDATE' THEN
            RAISE EXCEPTION 'collection parent key is immutable';
        ELSIF TG_OP = 'INSERT' THEN
            -- 删除父项后保留上次版本。相同主键重建时不得回到旧版。
            INSERT INTO {versions} AS v (model_id, foreign_key_id, parent_id, version, active)
            SELECT {model_id}, {field_id}, n.{key}, 1, true FROM new_rows n ORDER BY n.{key}
            ON CONFLICT (model_id, foreign_key_id, parent_id)
            DO UPDATE SET version = v.version + 1, active = true WHERE NOT v.active;
            GET DIAGNOSTICS touched = ROW_COUNT;
            IF touched <> (SELECT count(*) FROM new_rows) THEN
                RAISE EXCEPTION 'collection already active';
            END IF;
            RETURN NULL;
        END IF;
        SELECT ARRAY(SELECT o.{key} FROM old_rows o ORDER BY 1 LIMIT {stop_at}) INTO parents;
    ELSIF TG_OP = 'INSERT' THEN
        SELECT ARRAY(SELECT DISTINCT n.{foreign} FROM new_rows n ORDER BY 1 LIMIT {stop_at}) INTO parents;
    ELSIF TG_OP = 'DELETE' THEN
        SELECT ARRAY(SELECT DISTINCT o.{foreign} FROM old_rows o ORDER BY 1 LIMIT {stop_at}) INTO parents;
    ELSE
        SELECT ARRAY(SELECT o.{foreign} FROM old_rows o
                     UNION SELECT n.{foreign} FROM new_rows n ORDER BY 1 LIMIT {stop_at}) INTO parents;
    END IF;

    IF cardinality(parents) = 0 THEN RETURN NULL; END IF;
    -- 原项最多各贡献一个旧范围和一个新范围。超出预算时整条语句失败。
    IF cardinality(parents) >= {stop_at} THEN
        RAISE EXCEPTION 'collection scope limit exceeded';
    END IF;
    -- 同组多项只推进一次，迁移时旧新范围按同一顺序取得现有版本行。
    PERFORM v.parent_id FROM {versions} v
    WHERE v.model_id = {model_id} AND v.foreign_key_id = {field_id}
        AND v.parent_id = ANY(parents) AND v.active
    ORDER BY v.parent_id FOR UPDATE;
    GET DIAGNOSTICS touched = ROW_COUNT;
    IF touched <> cardinality(parents) THEN
        RAISE EXCEPTION 'collection version missing' USING ERRCODE = 'NU001';
    END IF;

    UPDATE {versions} v SET
        active = TG_TABLE_NAME <> {parent_name},
        version = CASE WHEN TG_TABLE_NAME = {parent_name} THEN v.version ELSE v.version + 1 END
    WHERE v.model_id = {model_id} AND v.foreign_key_id = {field_id}
        AND v.parent_id = ANY(parents) AND v.active;
    GET DIAGNOSTICS touched = ROW_COUNT;
    IF touched <> cardinality(parents) THEN
        RAISE EXCEPTION 'incomplete version update' USING ERRCODE = 'NU001';
    END IF;
    RETURN NULL;
END;
