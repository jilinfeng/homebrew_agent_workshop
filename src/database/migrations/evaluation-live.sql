ALTER TABLE workbench_ops.evaluation_jobs
  DROP CONSTRAINT evaluation_jobs_plan_check,
  DROP CONSTRAINT evaluation_jobs_status_check,
  ADD COLUMN report_id uuid UNIQUE REFERENCES workbench_ops.evidence(id),
  ADD CHECK ((plan->>'mode') IN ('live','simulation')),
  ADD CHECK (status IN ('queued','running','stopping','stopped','completed','blocked','unknown','review'));

CREATE OR REPLACE FUNCTION workbench_admin.evaluation_jobs(session_token text, action text, target uuid, nonce text, config jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  operator_key text;
  result jsonb;
BEGIN
  SELECT operator_id INTO operator_key FROM workbench_admin.require_operator(session_token);
  IF action='create' THEN
    IF nonce IS NULL OR nonce !~ '^[0-9a-f]{32}$' OR coalesce(config->>'mode','') NOT IN ('simulation','live') OR (config->>'mode'='live' AND config->>'confirmed' IS DISTINCT FROM 'true')
      OR jsonb_typeof(config->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(config->'items') NOT BETWEEN 1 AND 40
      OR octet_length(config::text)>8192 THEN RAISE EXCEPTION 'invalid evaluation'; END IF;
    IF config->>'baseline' IS NOT NULL AND NOT EXISTS (
      SELECT FROM workbench_ops.evidence WHERE kind='evaluation' AND id=(config->>'baseline')::uuid
        AND report->>'suite'=config->>'suite') THEN RETURN NULL; END IF;
    INSERT INTO workbench_ops.evaluation_jobs(actor,request_key,plan) VALUES(operator_key,nonce,config)
      ON CONFLICT(actor,request_key) DO NOTHING;
    SELECT id INTO target FROM workbench_ops.evaluation_jobs
      WHERE actor=operator_key AND request_key=nonce AND plan=config;
    IF target IS NULL THEN RETURN NULL; END IF;
  ELSIF action='stop' AND target IS NOT NULL THEN
    PERFORM id FROM workbench_ops.evaluation_jobs WHERE id=target FOR UPDATE;
    UPDATE workbench_ops.evaluation_jobs j SET stopped_by=operator_key,
      status=CASE WHEN EXISTS (SELECT FROM workbench_ops.evaluation_requests r WHERE r.job=j.id AND actual_input IS NULL)
        THEN 'stopping' ELSE 'stopped' END, reason='operator'
      WHERE id=target AND status IN ('queued','running','review');
  ELSIF action<>'get' THEN RAISE EXCEPTION 'invalid operation';
  END IF;
  SELECT coalesce(jsonb_agg(snapshot ORDER BY created_at DESC,id DESC),'[]') INTO result FROM (
    SELECT j.created_at,j.id,jsonb_build_object('id',j.id,'plan',j.plan,'status',j.status,'reason',j.reason,
      'createdAt',j.created_at,'heartbeat',j.heartbeat,'reportId',j.report_id,'finished',j.finished,
      'usage',jsonb_build_object('requests',coalesce(u.requests,0),'input',coalesce(u.input,0),'output',coalesce(u.output,0),
        'pending',coalesce(u.pending,0),'heldInput',coalesce(u.held_input,0),'heldOutput',coalesce(u.held_output,0))) snapshot
    FROM workbench_ops.evaluation_jobs j LEFT JOIN workbench_ops.evaluation_usage u ON u.job=j.id
    WHERE target IS NULL OR j.id=target ORDER BY j.created_at DESC,j.id DESC LIMIT 30
  ) snapshots;
  RETURN CASE WHEN target IS NULL THEN result ELSE result->0 END;
END $$;

CREATE OR REPLACE FUNCTION workbench_scope.claim_evaluation(job_mode text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  task workbench_ops.evaluation_jobs%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('workbench.claim_evaluation'));
  UPDATE workbench_ops.evaluation_jobs SET status='unknown',reason='heartbeat'
    WHERE status IN ('running','stopping') AND heartbeat < clock_timestamp()-interval '2 minutes';
  IF EXISTS(SELECT FROM workbench_ops.evaluation_jobs WHERE status IN ('running','stopping')) THEN RETURN NULL; END IF;
  SELECT * INTO task FROM workbench_ops.evaluation_jobs WHERE status='queued' AND plan->>'mode'=job_mode
    ORDER BY created_at,id LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE workbench_ops.evaluation_jobs SET status='running',lease=gen_random_uuid(),heartbeat=clock_timestamp()
    WHERE id=task.id RETURNING * INTO task;
  RETURN jsonb_build_object('id',task.id,'lease',task.lease,'plan',task.plan);
END $$;

CREATE OR REPLACE FUNCTION workbench_scope.claim_evaluation() RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT workbench_scope.claim_evaluation('simulation')
$$;

CREATE OR REPLACE FUNCTION workbench_scope.evaluation_step(target uuid, owner_key uuid, action text, item_key text, request_slot text, n_in integer, n_out integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  task workbench_ops.evaluation_jobs%ROWTYPE;
  receipt workbench_ops.evaluation_requests%ROWTYPE;
  usage workbench_ops.evaluation_usage%ROWTYPE;
  budget jsonb;
BEGIN
  SELECT * INTO task FROM workbench_ops.evaluation_jobs WHERE id=target AND lease=owner_key FOR UPDATE;
  IF NOT FOUND THEN RETURN 'denied'; END IF;
  IF action='settle' THEN
    SELECT * INTO receipt FROM workbench_ops.evaluation_requests
      WHERE job=target AND slot=request_slot AND item=item_key;
    IF NOT FOUND OR n_in IS NULL OR n_out IS NULL OR n_in<0 OR n_out<0 THEN RETURN 'invalid'; END IF;
    IF receipt.actual_input IS NOT NULL THEN
      RETURN CASE WHEN (receipt.actual_input,receipt.actual_output)=(n_in,n_out) THEN 'settled' ELSE 'conflict' END;
    END IF;
    UPDATE workbench_ops.evaluation_requests SET actual_input=n_in,actual_output=n_out
      WHERE job=target AND slot=request_slot;
    IF n_in>receipt.reserved_input OR n_out>receipt.reserved_output THEN
      UPDATE workbench_ops.evaluation_jobs SET status='blocked',reason='estimate' WHERE id=target;
      RETURN 'blocked';
    END IF;
    IF task.status='stopping' AND NOT EXISTS(SELECT FROM workbench_ops.evaluation_requests WHERE job=target AND actual_input IS NULL) THEN
      UPDATE workbench_ops.evaluation_jobs SET status='stopped' WHERE id=target;
    END IF;
    RETURN 'settled';
  END IF;
  IF action='fail' AND task.status IN ('running','review','stopping') THEN
    UPDATE workbench_ops.evaluation_jobs SET
      status=CASE WHEN EXISTS(SELECT FROM workbench_ops.evaluation_requests WHERE job=target AND actual_input IS NULL)
        THEN 'unknown' ELSE 'blocked' END,
      reason=CASE WHEN item_key IN ('preflight','execution','archive','version') THEN item_key ELSE 'execution' END
      WHERE id=target RETURNING status INTO task.status;
    RETURN task.status;
  END IF;
  IF action='unknown' AND task.status IN ('running','stopping','blocked') THEN
    UPDATE workbench_ops.evaluation_jobs SET status='unknown',reason='receipt' WHERE id=target;
    RETURN 'unknown';
  END IF;
  IF task.status<>'running' THEN RETURN task.status; END IF;
  IF action='heartbeat' THEN
    UPDATE workbench_ops.evaluation_jobs SET heartbeat=clock_timestamp() WHERE id=target;
    RETURN 'running';
  END IF;
  IF item_key IS NULL OR NOT (task.plan->'items' ? item_key) OR item_key=ANY(task.finished) THEN RETURN 'invalid'; END IF;
  IF action='finish' THEN
    IF NOT EXISTS(SELECT FROM workbench_ops.evaluation_requests WHERE job=target AND item=item_key)
      OR EXISTS(SELECT FROM workbench_ops.evaluation_requests WHERE job=target AND item=item_key AND actual_input IS NULL)
      THEN RETURN 'invalid'; END IF;
    UPDATE workbench_ops.evaluation_jobs SET finished=array_append(finished,item_key),heartbeat=clock_timestamp(),
      status=CASE WHEN cardinality(finished)+1=jsonb_array_length(plan->'items') THEN CASE WHEN plan->>'mode'='live' THEN 'review' ELSE 'completed' END ELSE 'running' END
      WHERE id=target RETURNING status INTO task.status;
    RETURN task.status;
  END IF;
  IF action<>'reserve' OR request_slot IS NULL OR request_slot !~ '^[a-zA-Z0-9_-]{1,80}$'
    OR n_in IS NULL OR n_out IS NULL OR n_in<=0 OR n_out<=0 THEN RETURN 'invalid'; END IF;
  IF EXISTS(SELECT FROM workbench_ops.evaluation_requests WHERE job=target AND slot=request_slot) THEN RETURN 'duplicate'; END IF;
  SELECT * INTO usage FROM workbench_ops.evaluation_usage WHERE job=target;
  budget=task.plan->'budget';
  IF coalesce(usage.requests,0)+1>coalesce((budget->>'requests')::int,0)
    OR coalesce(usage.input+usage.held_input,0)+n_in>coalesce((budget->>'input')::int,0)
    OR coalesce(usage.output+usage.held_output,0)+n_out>coalesce((budget->>'output')::int,0) THEN
    UPDATE workbench_ops.evaluation_jobs SET status='blocked',reason='budget' WHERE id=target;
    RETURN 'blocked';
  END IF;
  INSERT INTO workbench_ops.evaluation_requests(job,slot,item,reserved_input,reserved_output)
    VALUES(target,request_slot,item_key,n_in,n_out);
  UPDATE workbench_ops.evaluation_jobs SET heartbeat=clock_timestamp() WHERE id=target;
  RETURN 'reserved';
END $$;

REVOKE ALL ON FUNCTION workbench_admin.evaluation_jobs(text,text,uuid,text,jsonb),
  workbench_scope.claim_evaluation(),workbench_scope.claim_evaluation(text),workbench_scope.evaluation_step(uuid,uuid,text,text,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.evaluation_jobs(text,text,uuid,text,jsonb) TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_scope.claim_evaluation(),workbench_scope.claim_evaluation(text),workbench_scope.evaluation_step(uuid,uuid,text,text,text,integer,integer) TO workbench_worker;

-- Only the lease owner may publish a completed, reconciled run. A retry returns the original ID.
CREATE FUNCTION workbench_scope.publish_evaluation(target uuid,owner_key uuid,payload jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  task workbench_ops.evaluation_jobs%ROWTYPE;
  result uuid;
  next_batch integer;
  current_item text;
  row_data jsonb;
  charged bigint;
  calls integer;
BEGIN
  SELECT * INTO task FROM workbench_ops.evaluation_jobs WHERE id=target AND lease=owner_key FOR UPDATE;
  IF NOT FOUND OR task.plan->>'mode'<>'live' THEN RETURN NULL; END IF;
  IF task.report_id IS NOT NULL THEN RETURN task.report_id; END IF;
  IF task.status<>'review' OR payload IS NULL OR octet_length(payload::text)>65536
     OR payload->>'mode' IS DISTINCT FROM 'local'
     OR NOT payload @> (task.plan - ARRAY['mode','confirmed','items','budget','baseline'])
     OR EXISTS (SELECT FROM workbench_ops.evaluation_requests WHERE job=target AND actual_input IS NULL)
     OR (SELECT count(*) FROM jsonb_array_elements(payload->'cases') c WHERE c->>'status'<>'pending')<>cardinality(task.finished)
    THEN RETURN NULL; END IF;
  FOREACH current_item IN ARRAY task.finished LOOP
    SELECT c INTO row_data FROM jsonb_array_elements(payload->'cases') c
      WHERE concat_ws('-',c->>'id',c->>'arm')=current_item AND c->>'status'<>'pending';
    SELECT count(*),sum(actual_input::bigint+actual_output) INTO calls,charged
      FROM workbench_ops.evaluation_requests WHERE job=target AND evaluation_requests.item=current_item;
    IF calls=0 OR charged IS DISTINCT FROM (row_data->>'tokens')::bigint
       OR (row_data ? 'arm' AND calls IS DISTINCT FROM (row_data->>'calls')::integer)
      THEN RAISE EXCEPTION 'Evaluation receipt mismatch'; END IF;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtext('workbench.live.archive'));
  SELECT coalesce(max((report->>'batch')::integer),0)+1 INTO next_batch FROM workbench_ops.evidence
    WHERE kind='evaluation' AND report->>'suite'=payload->>'suite' AND report->>'version'=payload->>'version' AND report->>'mode'='local';
  INSERT INTO workbench_ops.evidence(kind,report) VALUES ('evaluation',payload||jsonb_build_object('batch',next_batch)) RETURNING id INTO result;
  UPDATE workbench_ops.evaluation_jobs SET status='completed',report_id=result WHERE id=target;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION workbench_scope.publish_evaluation(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.publish_evaluation(uuid,uuid,jsonb) TO workbench_worker;
