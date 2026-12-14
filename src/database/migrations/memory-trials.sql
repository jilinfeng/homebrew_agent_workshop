-- One request, one scope, at most one model call. No persistent policy overrides.
CREATE TABLE workbench_scope.memory_trials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace uuid NOT NULL REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  project uuid,
  consent uuid NOT NULL,
  idle integer NOT NULL CHECK (idle BETWEEN 0 AND 1800),
  account_wait integer NOT NULL CHECK (account_wait BETWEEN 0 AND 21600),
  scope_wait integer NOT NULL CHECK (scope_wait BETWEEN 0 AND 43200),
  requested timestamptz NOT NULL DEFAULT clock_timestamp(),
  result text NOT NULL DEFAULT 'queued',
  finished timestamptz
);
CREATE UNIQUE INDEX memory_trial_active ON workbench_scope.memory_trials(workspace)
  WHERE result IN ('queued','running');
CREATE INDEX memory_trial_recent ON workbench_scope.memory_trials(requested DESC);
-- Only newly queued rows may have the initial delay shortened. Never re-send
-- in-flight, previously deferred or pre-migration candidates on this path.
ALTER TABLE memory_pending ADD COLUMN initial_wait boolean NOT NULL DEFAULT false;
ALTER TABLE memory_pending ALTER COLUMN initial_wait SET DEFAULT true;
CREATE FUNCTION workbench_scope.memory_rescheduled() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.initial_wait := false;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_rescheduled BEFORE UPDATE OF due ON memory_pending
  FOR EACH ROW EXECUTE FUNCTION workbench_scope.memory_rescheduled();

CREATE VIEW workbench_scope.trial_workspaces AS
  SELECT w.id, u.email, m.version FROM public.p1_workspaces w JOIN public."user" u ON u.id=w.user_id
  JOIN public.memory_settings m ON m.workspace_id=w.id
  WHERE u.email ~ '^memory-eval-[a-z0-9-]+@example[.]test$' AND m.enabled AND m.organizer IS NOT NULL;

-- Invoker only. Called by the migration owner or via the authenticated admin wrapper.
CREATE FUNCTION workbench_scope.request_memory_trial(w uuid, p uuid, idle_seconds integer, account_seconds integer,
  scope_seconds integer, actor text DEFAULT 'deployment', actor_email text DEFAULT 'deployment')
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE ticket uuid;
BEGIN
  UPDATE workbench_scope.memory_trials SET result='expired',finished=now()
    WHERE workspace=w AND result IN ('queued','running') AND requested<now()-interval '5 minutes';
  INSERT INTO workbench_scope.memory_trials(workspace,project,consent,idle,account_wait,scope_wait)
    SELECT w,p,t.version,idle_seconds,account_seconds,scope_seconds FROM workbench_scope.trial_workspaces t
    WHERE t.id=w AND EXISTS(SELECT FROM public.memory_pending q WHERE q.workspace_id=w AND q.consent=t.version
      AND q.project_id IS NOT DISTINCT FROM p)
    ON CONFLICT DO NOTHING RETURNING id INTO ticket;
  IF ticket IS NOT NULL THEN
    INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,run_id,action,reason,change_summary,result)
      VALUES(actor,actor_email,w,ticket,'memoryTrial','一次性评测整理',
        jsonb_build_object('project',p,'idle',idle_seconds,'account',account_seconds,'scope',scope_seconds),'requested');
  END IF;
  RETURN ticket;
END $$;
REVOKE ALL ON FUNCTION workbench_scope.request_memory_trial(uuid,uuid,integer,integer,integer,text,text) FROM PUBLIC;

CREATE FUNCTION workbench_admin.memory_trial(token text,w uuid,p uuid,i integer,a integer,s integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor record;
BEGIN
  SELECT * INTO actor FROM workbench_admin.require_operator(token);
  RETURN workbench_scope.request_memory_trial(w,p,i,a,s,actor.operator_id,actor.email);
END $$;

CREATE FUNCTION workbench_admin.memory_trials(token text) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(token);
  RETURN QUERY SELECT jsonb_build_object('workspace',t.id,'email',t.email,'project',s.project,'pending',s.n,
    'status',CASE WHEN r.result IN ('queued','running') AND r.requested<now()-interval '5 minutes' THEN 'expired' ELSE r.result END,
    'requested',r.requested)
  FROM workbench_scope.trial_workspaces t
  CROSS JOIN LATERAL (
    SELECT project_id AS project,count(*) AS n FROM public.memory_pending WHERE workspace_id=t.id AND consent=t.version GROUP BY project_id
    UNION ALL
    SELECT DISTINCT project,0 FROM workbench_scope.memory_trials tr WHERE tr.workspace=t.id AND tr.requested>now()-interval '24 hours'
      AND NOT EXISTS(SELECT FROM public.memory_pending q WHERE q.workspace_id=t.id AND q.consent=t.version
        AND q.project_id IS NOT DISTINCT FROM tr.project)
  ) s
  LEFT JOIN LATERAL (SELECT result,requested FROM workbench_scope.memory_trials
    WHERE workspace=t.id AND project IS NOT DISTINCT FROM s.project ORDER BY requested DESC LIMIT 1) r ON true
  ORDER BY t.email,s.project LIMIT 200;
END $$;
REVOKE ALL ON FUNCTION workbench_admin.memory_trials(text),workbench_admin.memory_trial(text,uuid,uuid,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.memory_trials(text),workbench_admin.memory_trial(text,uuid,uuid,integer,integer,integer) TO workbench_web;

CREATE FUNCTION workbench_scope.memory_trial_waiting() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS(SELECT FROM workbench_scope.memory_trials WHERE result IN ('queued','running')
    AND (result='queued' OR requested<now()-interval '5 minutes'))
$$;
REVOKE ALL ON FUNCTION workbench_scope.memory_trial_waiting() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.memory_trial_waiting() TO workbench_worker;

-- The Worker holds the same global advisory lock as the periodic sweep.
CREATE FUNCTION workbench_scope.take_memory_trial() RETURNS SETOF workbench_scope.memory_trials
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  UPDATE workbench_scope.memory_trials SET result='expired',finished=now()
    WHERE result IN ('queued','running') AND requested<now()-interval '5 minutes';
  UPDATE workbench_scope.memory_trials r SET result='running'
    WHERE r.id=(SELECT id FROM workbench_scope.memory_trials WHERE result='queued' AND requested>now()-interval '5 minutes'
      ORDER BY requested LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING r.*
$$;
CREATE FUNCTION workbench_scope.finish_memory_trial(ticket uuid,outcome text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH completed AS (
    UPDATE workbench_scope.memory_trials SET result=outcome,finished=clock_timestamp()
      WHERE id=ticket AND result='running' RETURNING workspace
  )
  UPDATE workbench_admin.audit a SET change_summary=a.change_summary || jsonb_build_object('outcome',outcome),
    result=CASE WHEN outcome='failed' THEN 'failed' ELSE 'succeeded' END
    FROM completed c WHERE a.workspace_id=c.workspace AND a.run_id=ticket AND a.action='memoryTrial'
$$;
REVOKE ALL ON FUNCTION workbench_scope.take_memory_trial(),workbench_scope.finish_memory_trial(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.take_memory_trial(),workbench_scope.finish_memory_trial(uuid,text) TO workbench_worker;

-- Retain normal admission, concurrency and spending limits for every dispatch.
CREATE OR REPLACE FUNCTION workbench_scope.memory_admit(project uuid, model_name text, batch uuid, expanded boolean, isolated boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := workbench_scope.workspace(); moment timestamptz; month_start date; lim jsonb; usage record;
  trial workbench_scope.memory_trials%ROWTYPE;
  ticket uuid := nullif(current_setting('workbench.memory_trial',true),'')::uuid;
  cost integer := CASE WHEN expanded THEN 10000 ELSE 6800 END;
BEGIN
  IF expanded IS NULL OR isolated IS NULL OR model_name IS NULL OR
    NOT EXISTS(SELECT FROM public.memory_settings WHERE workspace_id=w AND enabled AND organizer=model_name
      AND (NOT expanded OR semantic)) THEN RETURN 'disabled'; END IF;
  IF w IS NULL OR NOT pg_try_advisory_xact_lock(421816,1) THEN RETURN 'busy'; END IF;
  PERFORM workbench_usage.lock_scope(w);
  moment := clock_timestamp();
  IF ticket IS NOT NULL THEN
    SELECT r.* INTO trial FROM workbench_scope.memory_trials r JOIN workbench_scope.trial_workspaces t
      ON t.id=r.workspace AND t.version=r.consent
      WHERE r.id=ticket AND r.workspace=w AND r.project IS NOT DISTINCT FROM memory_admit.project
        AND r.result='running' AND r.requested>moment-interval '5 minutes';
    IF NOT FOUND THEN RETURN 'disabled'; END IF;
  END IF;
  month_start := workbench_usage.cycle(moment);
  IF EXISTS(SELECT FROM public.p1_runs WHERE status IN ('queued','running') AND (NOT isolated OR model=model_name) AND
      (approval IS NULL OR approval_decision IS NOT NULL))
    OR (NOT isolated AND EXISTS(SELECT FROM public.p1_sessions WHERE (ticket IS NULL OR workspace_id<>w) AND last_finished>moment-interval '2 minutes'))
    OR (isolated AND EXISTS(SELECT FROM workbench_usage.ledger WHERE metric='model' AND run_type<>'memory'
      AND (ticket IS NULL OR workspace_id<>w) AND model=model_name AND settled_at>moment-interval '2 minutes'))
    OR EXISTS(SELECT FROM public.p2_runs WHERE (NOT isolated OR model=model_name) AND status IN ('queued','running'))
    THEN RETURN 'busy'; END IF;

  IF (SELECT count(*)=3 AND bool_and(recent.outcome IN ('failed','unknown')) FROM (
    SELECT outcome FROM workbench_usage.ledger WHERE run_type='memory' AND model=model_name
      AND created_at>moment-interval '24 hours' ORDER BY created_at DESC LIMIT 3
  ) recent) THEN RETURN 'global'; END IF;
  SELECT count(*) AS n, sum(charged_tokens) AS tokens, max(created_at) AS last_call,
    count(*) FILTER (WHERE workspace_id=w) AS own,
    sum(charged_tokens) FILTER (WHERE workspace_id=w) AS own_tokens,
    max(created_at) FILTER (WHERE workspace_id=w) AS own_last,
    max(created_at) FILTER (WHERE workspace_id=w AND memory_project IS NOT DISTINCT FROM project) AS scope_last
    INTO usage FROM workbench_usage.ledger WHERE run_type='memory' AND created_at>moment-interval '24 hours';
  IF usage.n>=30 OR usage.tokens+cost>204000 OR usage.last_call>moment-interval '60 seconds' THEN RETURN 'global'; END IF;
  IF usage.own>=(CASE WHEN expanded THEN 4 ELSE 3 END) OR usage.own_tokens+cost>(CASE WHEN expanded THEN 40000 ELSE 20400 END) OR usage.own_last>moment-coalesce(make_interval(secs=>trial.account_wait),interval '6 hours')
    OR usage.scope_last>moment-coalesce(make_interval(secs=>trial.scope_wait),CASE WHEN expanded THEN interval '6 hours' ELSE interval '12 hours' END) THEN RETURN 'cooldown'; END IF;
  lim := workbench_usage.effective(w);
  SELECT count(*) AS calls, sum(CASE WHEN state IN ('reserved','started') THEN reserved_tokens ELSE charged_tokens END) AS tokens,
    sum(charged_tokens) FILTER (WHERE run_type='memory') AS monthly INTO usage
    FROM workbench_usage.ledger WHERE workspace_id=w AND cycle=month_start AND metric='model'
      AND state IN ('reserved','started','settled');
  IF coalesce(usage.monthly,0)+cost>(CASE WHEN expanded THEN 1200000 ELSE 300000 END) OR usage.calls+1>(lim->>'monthModelCalls')::bigint*0.8
    OR coalesce(usage.tokens,0)+cost>(lim->>'monthTokens')::bigint*0.8
    OR (lim->>'runTokens')::bigint<cost OR (lim->>'runModelCalls')::bigint<1 THEN RETURN 'budget'; END IF;
  -- Commit the worst case before network I/O. A lost Worker cannot release a possibly sent call.
  INSERT INTO workbench_usage.ledger(id,workspace_id,run_type,run_id,operation_id,cycle,metric,model,
    memory_project,state,reserved_tokens,charged_tokens,quality,outcome,settled_at)
    VALUES(batch,w,'memory',batch,batch,month_start,'model',model_name,project,'settled',cost,cost,'unknown','unknown',moment);
  RETURN 'ok';
END $$;
