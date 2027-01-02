  -- 只有独立的新安装包含此段。旧受理、提交和普通查询不能代替流程决定。
  DECLARE
    r @schema.__nowui_round%ROWTYPE;
    ticket jsonb;
    pos int;
  BEGIN
    IF op='lockVote' THEN
      -- 先锁原记录，后锁实例。等待结束后另发语句核整份轮次原件。
      SELECT * INTO STRICT r FROM @schema.__nowui_round
        WHERE entry=(b->'proposal'->>'entry')::uuid FOR UPDATE;
      IF r.completed IS NOT NULL THEN RETURN '"conflict"'::jsonb; END IF;
    ELSE
      SELECT * INTO STRICT r FROM @schema.__nowui_round;
    END IF;
    IF r.proposal->>'build' IS DISTINCT FROM deployed THEN
      RAISE EXCEPTION 'wrong deployment' USING ERRCODE='NU001';
    END IF;
    IF op IN ('verifyReview','lookupVote','lockVote') THEN
      IF b IS DISTINCT FROM jsonb_build_object('proposal',r.proposal,
        'seats',(SELECT jsonb_agg(assignment ORDER BY position) FROM @schema.__nowui_seats WHERE entry=r.entry),
        'votes',coalesce((SELECT jsonb_agg(vote ORDER BY position) FROM @schema.__nowui_votes
                            WHERE entry=r.entry AND original IS NULL),'[]'::jsonb)) THEN
        RAISE EXCEPTION 'unconfirmed review' USING ERRCODE='NU001';
      END IF;
      IF op='verifyReview' THEN RETURN '"ok"'::jsonb; END IF;
      IF op='lockVote' THEN
        UPDATE @schema.__nowui_round SET locked_by=pg_current_xact_id(),locked_attempt=a
          WHERE entry=r.entry AND locked_by IS NULL AND EXISTS (
            SELECT FROM @schema.__nowui_receipts WHERE original=k AND holder=h AND attempt=a AND state='started');
        IF NOT FOUND THEN RAISE EXCEPTION 'wrong attempt' USING ERRCODE='NU001'; END IF;
        RETURN '"ok"'::jsonb;
      END IF;
      SELECT binding,state INTO found_binding,current_state FROM @schema.__nowui_receipts WHERE original=k;
      IF NOT FOUND THEN RETURN '"unknown"'::jsonb; END IF;
      SELECT v.position INTO pos FROM @schema.__nowui_votes v JOIN @schema.__nowui_receipts w USING(original,attempt)
        WHERE v.entry=r.entry AND v.original=k AND v.decision=r.completed
          AND v.vote-'revision'-'path'=w.binding->'decision';
      IF (current_state='committed') IS DISTINCT FROM (pos IS NOT NULL) THEN
        RAISE EXCEPTION 'unconfirmed decision' USING ERRCODE='NU001';
      END IF;
      RETURN jsonb_build_object('state',current_state,'scope',found_binding-'digest'-'decision',
                                'decision',found_binding->'decision','position',pos);
    ELSIF op='acceptVote' THEN
      ticket := b->'decision';
      IF (jsonb_build_array(k[1],k[2],k[3],k[5])=r.proposal->'root'
          AND b-'appointment'-'decision'=r.proposal->'update'
          AND (ticket->>'entry')::uuid=r.entry AND ticket->>'choice'='approve'
          AND (ticket->>'id')::uuid <> '00000000-0000-0000-0000-000000000000'::uuid
          AND EXISTS (SELECT FROM @schema.__nowui_seats WHERE entry=r.entry
            AND seat=(ticket->>'seat')::uuid AND assignment=ticket->'assignment'
            AND (assignment->>'account')::uuid=k[4] AND assignment->'appointment'=b->'appointment')) IS NOT TRUE THEN
        RETURN '"conflict"'::jsonb;
      END IF;
      op := 'acceptAudit';
    ELSIF op='commitVote' THEN
      ticket := b->'vote';
      UPDATE @schema.__nowui_round SET completed=(ticket->>'id')::uuid,locked_by=NULL,locked_attempt=NULL
        WHERE entry=r.entry AND completed IS NULL AND locked_by=pg_current_xact_id() AND locked_attempt=a
          AND ticket->>'choice'='approve'
          AND (ticket->>'revision')::uuid <> '00000000-0000-0000-0000-000000000000'::uuid
          AND (ticket->>'path')::uuid <> '00000000-0000-0000-0000-000000000000'::uuid
          AND EXISTS (SELECT FROM @schema.__nowui_receipts WHERE original=k AND holder=h
            AND attempt=a AND state='started' AND binding->'decision'=ticket-'revision'-'path');
      IF NOT FOUND THEN RAISE EXCEPTION 'unconfirmed vote' USING ERRCODE='NU001'; END IF;
      INSERT INTO @schema.__nowui_votes(entry,position,seat,decision,vote,original,attempt)
        VALUES(r.entry,(SELECT count(*) FROM @schema.__nowui_votes WHERE entry=r.entry),
               (ticket->>'seat')::uuid,(ticket->>'id')::uuid,ticket,k,a);
      op := 'commitAudit';
    ELSIF op='acceptAudit' THEN
      RETURN '"conflict"'::jsonb;
    ELSIF op NOT IN ('start','stop') THEN
      RAISE EXCEPTION 'review required' USING ERRCODE='NU001';
    END IF;
  END;
