-- 仅新建独立所有者的空模式。单条原键只有一个持有者和至多一次尝试。
CREATE TABLE @schema.__nowui_receipts (
  original uuid[] PRIMARY KEY CHECK (array_length(original,1)=6),
  binding jsonb NOT NULL,
  holder uuid NOT NULL,
  attempt uuid,
  state text NOT NULL CHECK(state IN ('accepted','started','committed','terminated')),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  reason text,
  created_keys jsonb,
  audit_trace uuid UNIQUE,
  audit_revision uuid,
  audit_paths uuid[],
  -- 路径的第 i 项对应原受理 binding.rows 的第 i 项，不复制资源或请求值。
  CHECK (CASE WHEN state='committed' AND NOT binding ? 'kind' THEN
    attempt IS NOT NULL AND audit_trace IS NOT NULL AND audit_revision IS NOT NULL
    AND audit_revision <> '00000000-0000-0000-0000-000000000000'::uuid
    AND audit_paths IS NOT NULL AND cardinality(audit_paths) BETWEEN 1 AND 100
    AND cardinality(audit_paths) IS NOT DISTINCT FROM jsonb_array_length(binding->'rows')
    AND array_position(audit_paths,NULL) IS NULL
    AND array_position(audit_paths,'00000000-0000-0000-0000-000000000000'::uuid) IS NULL
  ELSE audit_trace IS NULL AND audit_revision IS NULL AND audit_paths IS NULL END),
  CHECK ((created_keys IS NOT NULL) = (state='committed' AND binding->>'kind' IS NOT DISTINCT FROM 'create')),
  CHECK ((attempt IS NULL) = (started_at IS NULL)),
  CHECK ((state IN ('committed','terminated')) = (finished_at IS NOT NULL)),
  CHECK ((state='terminated') = (reason IS NOT NULL))
);
CREATE TABLE @schema.__nowui_receipt_origin AS
  SELECT '@epoch'::uuid AS epoch, c.oid AS relation, pg_relation_filenode(c.oid) AS storage
  FROM pg_class c WHERE c.oid='@schema.__nowui_receipts'::regclass;
REVOKE ALL ON @schema.__nowui_receipts, @schema.__nowui_receipt_origin FROM PUBLIC, @writer;

CREATE FUNCTION @schema.__nowui_receipt(e uuid, op text, k uuid[], h uuid, a uuid, b jsonb, deployed text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $receipt$
DECLARE
  found_binding jsonb;
  current_state text;
BEGIN
  -- 与发布事务在同一部署表上互斥，排队结束后按新语句快照复核。
  IF NOT EXISTS (SELECT FROM @schema.__nowui_build WHERE build_id=deployed)
    OR NOT EXISTS (SELECT FROM @schema.__nowui_receipt_origin AS o
    WHERE o.epoch=e AND o.relation='@schema.__nowui_receipts'::regclass
    AND o.storage=pg_relation_filenode(o.relation)) THEN
    RAISE EXCEPTION 'receipt history unavailable' USING ERRCODE='NU001';
  END IF;
@decision  IF op='lookupCreate' THEN
    SELECT jsonb_build_object('state',state,'scope',binding - 'digest','keys',created_keys)
      INTO found_binding FROM @schema.__nowui_receipts WHERE original=k;
    IF NOT FOUND THEN RETURN '"unknown"'::jsonb; END IF;
    RETURN found_binding;
  END IF;
  IF op='lookup' THEN
    SELECT binding,state INTO found_binding,current_state FROM @schema.__nowui_receipts WHERE original=k;
    IF NOT FOUND THEN RETURN '"unknown"'::jsonb; END IF;
    RETURN jsonb_build_object('state',current_state,'scope',found_binding - 'digest');
  END IF;
  IF h IS NULL THEN RAISE EXCEPTION 'missing holder'; END IF;
  IF (op='acceptAudit' AND NOT b ? 'kind' AND b->>'build'=deployed) OR (op='acceptCreate' AND b->>'kind'='create') THEN
    INSERT INTO @schema.__nowui_receipts(original,binding,holder,state)
      VALUES(k,b,h,'accepted') ON CONFLICT (original) DO NOTHING;
    IF FOUND THEN RETURN '"accepted"'::jsonb; END IF;
    SELECT binding INTO STRICT found_binding FROM @schema.__nowui_receipts WHERE original=k;
    IF found_binding=b THEN RETURN '"duplicate"'::jsonb; END IF;
    RETURN '"conflict"'::jsonb;
  ELSIF op='start' AND a IS NOT NULL THEN
    UPDATE @schema.__nowui_receipts SET state='started',attempt=a,started_at=clock_timestamp()
      WHERE original=k AND holder=h AND state='accepted' AND attempt IS NULL;
  ELSIF op='commitCreate' AND jsonb_typeof(b)='array' THEN
    UPDATE @schema.__nowui_receipts SET state='committed',finished_at=clock_timestamp(),created_keys=b
      WHERE original=k AND holder=h AND state='started' AND attempt=a
        AND binding->>'kind'='create' AND jsonb_array_length(b) BETWEEN 1 AND 100
        AND jsonb_array_length(b)=jsonb_array_length(binding->'uses'->'rows');
  ELSIF op='commitAudit' AND jsonb_typeof(b->'paths')='array'
    AND b->>'trace' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    UPDATE @schema.__nowui_receipts SET state='committed',finished_at=clock_timestamp(),
      audit_trace=(b->>'trace')::uuid, audit_revision=(b->>'revision')::uuid,
      audit_paths=ARRAY(SELECT jsonb_array_elements_text(b->'paths')::uuid)
      WHERE original=k AND holder=h AND state='started' AND attempt=a
        AND NOT binding ? 'kind' AND binding->>'build'=deployed
        AND jsonb_array_length(b->'paths')=jsonb_array_length(binding->'rows');
  ELSIF op='stop' AND b->>'reason' IN ('conflict','rejected','failed') THEN
    UPDATE @schema.__nowui_receipts SET state='terminated',finished_at=clock_timestamp(),reason=b->>'reason'
      WHERE original=k AND holder=h AND
        ((a IS NULL AND state='accepted') OR (state='started' AND attempt=a));
  ELSE
    RAISE EXCEPTION 'invalid receipt transition';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'unconfirmed receipt' USING ERRCODE='NU001'; END IF;
  RETURN '"ok"'::jsonb;
END; $receipt$;
REVOKE ALL ON FUNCTION @schema.__nowui_receipt(uuid,text,uuid[],uuid,uuid,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION @schema.__nowui_receipt(uuid,text,uuid[],uuid,uuid,jsonb,text) TO @writer;
