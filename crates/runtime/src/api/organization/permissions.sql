-- 新安装也须检查默认授权。三个表仅所有者有表级权限，执行角色只获指定列的 SELECT。
WITH ns AS (
    SELECT n.oid,n.nspowner,r.oid AS writer
    FROM pg_namespace n, pg_roles r
    WHERE n.oid=current_schema()::regnamespace AND r.rolname=$1::name
      AND NOT pg_has_role(r.oid,n.nspowner,'MEMBER')
      AND NOT has_schema_privilege(r.oid,n.oid,'CREATE')
), tables AS (
    SELECT c.*,n.nspowner,n.writer FROM pg_class c JOIN ns n ON c.relnamespace=n.oid
    WHERE c.relname IN ('__nowui_appointment','__nowui_reporting','__nowui_appointment_audit')
)
SELECT jsonb_build_array(p.oid,p.xmin::text,pg_get_functiondef(p.oid),p.proacl)
FROM pg_proc p JOIN ns n ON n.oid=p.pronamespace
JOIN unnest(ARRAY['__nowui_appoint','__nowui_lock_appointments','__nowui_change_reporting',
                  '__nowui_end_appointments'], $2::text[])
    AS expected(name,body) ON p.proname::text=expected.name AND p.prosrc=expected.body
WHERE p.proowner=n.nspowner AND p.prosecdef
  AND (SELECT count(*) FROM pg_proc q
       WHERE q.pronamespace=n.oid AND q.proname=p.proname)=1
  AND p.proacl IS NOT NULL AND has_function_privilege(n.writer,p.oid,'EXECUTE')
  AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) a WHERE a.grantee<>n.nspowner
                  AND (a.grantee<>n.writer OR a.is_grantable))
  AND NOT EXISTS (SELECT FROM tables t WHERE t.relowner<>t.nspowner OR EXISTS (
      SELECT FROM aclexplode(t.relacl) a WHERE a.grantee<>t.nspowner))
  AND NOT EXISTS (
      SELECT FROM tables t JOIN pg_attribute c ON c.attrelid=t.oid,
          LATERAL aclexplode(c.attacl) a
      WHERE c.attnum>0 AND a.grantee<>t.nspowner
        AND (a.grantee<>t.writer OR a.privilege_type<>'SELECT' OR a.is_grantable
             OR t.relname='__nowui_appointment_audit' OR c.attname LIKE 'audit%'))
ORDER BY p.proname
