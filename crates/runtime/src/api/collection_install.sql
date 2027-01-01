-- 只在受信所有者的新建事务中安装。既有父行包括没有成员的空组。
CREATE TABLE {versions} (
    model_id uuid NOT NULL CHECK (model_id = {model_id}),
    foreign_key_id uuid NOT NULL CHECK (foreign_key_id = {field_id}),
    parent_id uuid NOT NULL,
    version bigint NOT NULL CHECK (version > 0),
    active boolean NOT NULL,
    PRIMARY KEY (model_id, foreign_key_id, parent_id)
);
INSERT INTO {versions}
    SELECT {model_id}, {field_id}, {key}, 1, true FROM {parent};

CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql
    SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS {body};
REVOKE ALL ON FUNCTION {function}() FROM PUBLIC;

CREATE TRIGGER nu_insert AFTER INSERT ON {child}
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION {function}();
CREATE TRIGGER nu_update AFTER UPDATE ON {child}
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION {function}();
CREATE TRIGGER nu_delete AFTER DELETE ON {child}
    REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION {function}();
CREATE TRIGGER nu_truncate BEFORE TRUNCATE ON {child}
    FOR EACH STATEMENT EXECUTE FUNCTION {function}();

CREATE TRIGGER nu_insert AFTER INSERT ON {parent}
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION {function}();
CREATE TRIGGER nu_update BEFORE UPDATE OF {key} ON {parent}
    FOR EACH ROW WHEN (OLD.{key} IS DISTINCT FROM NEW.{key}) EXECUTE FUNCTION {function}();
CREATE TRIGGER nu_delete AFTER DELETE ON {parent}
    REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION {function}();
CREATE TRIGGER nu_truncate BEFORE TRUNCATE ON {parent}
    FOR EACH STATEMENT EXECUTE FUNCTION {function}();

ALTER TABLE {child} ENABLE ALWAYS TRIGGER nu_insert;
ALTER TABLE {child} ENABLE ALWAYS TRIGGER nu_update;
ALTER TABLE {child} ENABLE ALWAYS TRIGGER nu_delete;
ALTER TABLE {child} ENABLE ALWAYS TRIGGER nu_truncate;
ALTER TABLE {parent} ENABLE ALWAYS TRIGGER nu_insert;
ALTER TABLE {parent} ENABLE ALWAYS TRIGGER nu_update;
ALTER TABLE {parent} ENABLE ALWAYS TRIGGER nu_delete;
ALTER TABLE {parent} ENABLE ALWAYS TRIGGER nu_truncate;

-- 结构复核的表锁与父行 FOR UPDATE 分别授权。内部表不可由执行账号写入。
GRANT SELECT, MAINTAIN ON {versions}, __nowui_build, {parent} TO {writer};
GRANT UPDATE ({key}) ON {parent} TO {writer};
GRANT SELECT, DELETE ON {child} TO {writer};
