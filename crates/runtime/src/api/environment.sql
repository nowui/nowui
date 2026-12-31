-- 新建物理连接及准入快照使用同一组环境条件。只向外提供数据库和节点标识的摘要。
SELECT encode(sha256(convert_to(jsonb_build_array(
    (SELECT system_identifier FROM pg_catalog.pg_control_system()),
    pg_postmaster_start_time(), current_setting('server_version_num'),
    d.oid, n.oid, r.oid, n.nspowner, coalesce(n.nspacl,acldefault('n',n.nspowner)),
    has_schema_privilege(n.oid,'USAGE'), current_setting('session_replication_role'),
    current_setting('search_path'), current_setting('row_security'),
    current_setting('default_transaction_read_only'), pg_is_in_recovery())::text,'UTF8')),'hex'),
    NOT (pg_is_in_recovery() OR r.rolsuper OR r.rolbypassrls OR r.rolreplication)
      AND current_user = session_user
      AND current_setting('session_replication_role') = 'origin'
      AND current_setting('row_security') = 'on'
      AND current_setting('default_transaction_read_only') = 'off'
      AND current_schema() = $1 AND current_database() = $2 AND current_user = $3
      AND pg_my_temp_schema() = 0
FROM pg_catalog.pg_database d, pg_catalog.pg_namespace n, pg_catalog.pg_roles r
WHERE d.datname = current_database() AND n.nspname = current_schema() AND r.rolname = current_user
