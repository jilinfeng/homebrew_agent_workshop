-- Rehearsals only. A real execution path needs separate authorization and a provider adapter.
CREATE TABLE workbench_ops.evaluation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor text NOT NULL,
  request_key text NOT NULL,
  plan jsonb NOT NULL CHECK (plan->>'mode' = 'simulation'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','stopping','stopped','completed','blocked','unknown')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  heartbeat timestamptz,
  lease uuid,
  stopped_by text,
  finished text[] NOT NULL DEFAULT '{}',
  UNIQUE(actor,request_key)
);
CREATE INDEX evaluation_queue ON workbench_ops.evaluation_jobs(status,created_at,id);
CREATE TABLE workbench_ops.evaluation_requests (
  job uuid NOT NULL REFERENCES workbench_ops.evaluation_jobs,
  slot text NOT NULL,
  item text NOT NULL,
  reserved_input integer NOT NULL CHECK (reserved_input > 0),
  reserved_output integer NOT NULL CHECK (reserved_output > 0),
  actual_input integer CHECK (actual_input >= 0),
  actual_output integer CHECK (actual_output >= 0),
  CHECK ((actual_input IS NULL) = (actual_output IS NULL)),
  PRIMARY KEY(job,slot)
);

-- Count unconfirmed requests at their full reservation, including after a restart.
CREATE VIEW workbench_ops.evaluation_usage AS
 SELECT job, count(*) AS requests,
   coalesce(sum(actual_input),0) AS input, coalesce(sum(actual_output),0) AS output,
   count(*) FILTER (WHERE actual_input IS NULL) AS pending,
   coalesce(sum(reserved_input) FILTER (WHERE actual_input IS NULL),0) AS held_input,
   coalesce(sum(reserved_output) FILTER (WHERE actual_output IS NULL),0) AS held_output
 FROM workbench_ops.evaluation_requests GROUP BY job;

CREATE FUNCTION workbench_admin.evaluation_jobs(session_token text, action text, target uuid, nonce text, config jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  operator_key text;
  result jsonb;
BEGIN
  SELECT operator_id INTO operator_key FROM workbench_admin.require_operator(session_token);
  IF action='create' THEN
    IF nonce IS NULL OR nonce !~ '^[0-9a-f]{32}$' OR config->>'mode' IS DISTINCT FROM 'simulation'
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
      WHERE id=target AND status IN ('queued','running');
  ELSIF action<>'get' THEN RAISE EXCEPTION 'invalid operation';
  END IF;
  SELECT coalesce(jsonb_agg(snapshot ORDER BY created_at DESC,id DESC),'[]') INTO result FROM (
    SELECT j.created_at,j.id,jsonb_build_object('id',j.id,'plan',j.plan,'status',j.status,'reason',j.reason,
      'createdAt',j.created_at,'heartbeat',j.heartbeat,'finished',j.finished,
      'usage',jsonb_build_object('requests',coalesce(u.requests,0),'input',coalesce(u.input,0),'output',coalesce(u.output,0),
        'pending',coalesce(u.pending,0),'heldInput',coalesce(u.held_input,0),'heldOutput',coalesce(u.held_output,0))) snapshot
    FROM workbench_ops.evaluation_jobs j LEFT JOIN workbench_ops.evaluation_usage u ON u.job=j.id
    WHERE target IS NULL OR j.id=target ORDER BY j.created_at DESC,j.id DESC LIMIT 30
  ) snapshots;
  RETURN CASE WHEN target IS NULL THEN result ELSE result->0 END;
END $$;

CREATE FUNCTION workbench_scope.claim_evaluation() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  task workbench_ops.evaluation_jobs%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('workbench.claim_evaluation'));
  UPDATE workbench_ops.evaluation_jobs SET status='unknown',reason='heartbeat'
    WHERE status IN ('running','stopping') AND heartbeat < clock_timestamp()-interval '2 minutes';
  IF EXISTS(SELECT FROM workbench_ops.evaluation_jobs WHERE status IN ('running','stopping')) THEN RETURN NULL; END IF;
  SELECT * INTO task FROM workbench_ops.evaluation_jobs WHERE status='queued' AND plan->>'mode'='simulation'
    ORDER BY created_at,id LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE workbench_ops.evaluation_jobs SET status='running',lease=gen_random_uuid(),heartbeat=clock_timestamp()
    WHERE id=task.id RETURNING * INTO task;
  RETURN jsonb_build_object('id',task.id,'lease',task.lease,'plan',task.plan);
END $$;

CREATE FUNCTION workbench_scope.evaluation_step(target uuid, owner_key uuid, action text, item_key text, request_slot text, n_in integer, n_out integer)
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
      status=CASE WHEN cardinality(finished)+1=jsonb_array_length(plan->'items') THEN 'completed' ELSE 'running' END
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
  workbench_scope.claim_evaluation(),workbench_scope.evaluation_step(uuid,uuid,text,text,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.evaluation_jobs(text,text,uuid,text,jsonb) TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_scope.claim_evaluation(),workbench_scope.evaluation_step(uuid,uuid,text,text,text,integer,integer) TO workbench_worker;
