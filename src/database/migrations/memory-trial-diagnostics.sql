-- Shared read-only platform checks. Only memory_admit may reserve a call.
-- A manual trial excludes its own workspace from the recent-chat guard.
CREATE FUNCTION workbench_scope.memory_platform(model_name text, isolated boolean, trial_workspace uuid,
  moment timestamptz, expanded boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE
  cost integer := CASE WHEN expanded THEN 10000 ELSE 6800 END;
  call_limit constant integer := 30;
  token_limit constant integer := 204000;
  active boolean;
  quiet_at timestamptz;
  model_at timestamptz;
  calls_at timestamptz;
  tokens_at timestamptz;
  spacing_at timestamptz;
  calls bigint;
  tokens bigint;
  reasons text[] := '{}';
BEGIN
  active := EXISTS(SELECT FROM public.p1_runs WHERE status IN ('queued','running')
      AND (NOT isolated OR model=model_name) AND (approval IS NULL OR approval_decision IS NOT NULL))
    OR EXISTS(SELECT FROM public.p2_runs WHERE status IN ('queued','running') AND (NOT isolated OR model=model_name));
  IF isolated THEN
    SELECT max(settled_at)+interval '2 minutes' INTO quiet_at FROM workbench_usage.ledger
      WHERE metric='model' AND run_type<>'memory' AND model=model_name
        AND (trial_workspace IS NULL OR workspace_id<>trial_workspace) AND settled_at>moment-interval '2 minutes';
  ELSE
    SELECT max(last_finished)+interval '2 minutes' INTO quiet_at FROM public.p1_sessions
      WHERE (trial_workspace IS NULL OR workspace_id<>trial_workspace) AND last_finished>moment-interval '2 minutes';
  END IF;

  SELECT min(created_at)+interval '24 hours' INTO model_at FROM (
    SELECT created_at,outcome FROM workbench_usage.ledger WHERE run_type='memory' AND model=model_name
      AND created_at>moment-interval '24 hours' ORDER BY created_at DESC,id DESC LIMIT 3
  ) recent HAVING count(*)=3 AND bool_and(outcome IN ('failed','unknown'));

  -- Walk newest to oldest. The first row that no longer fits must age out,
  -- together with all older rows, before another reservation can fit.
  SELECT count(*),coalesce(sum(charged_tokens),0),
    max(created_at) FILTER (WHERE pos=call_limit)+interval '24 hours',
    max(created_at) FILTER (WHERE running_tokens+cost>token_limit)+interval '24 hours',
    max(created_at) FILTER (WHERE created_at>moment-interval '60 seconds')+interval '60 seconds'
  INTO calls,tokens,calls_at,tokens_at,spacing_at FROM (
    SELECT created_at,charged_tokens,row_number() OVER recent AS pos,sum(charged_tokens) OVER recent AS running_tokens
    FROM workbench_usage.ledger WHERE run_type='memory' AND created_at>moment-interval '24 hours'
    WINDOW recent AS (ORDER BY created_at DESC,id DESC ROWS UNBOUNDED PRECEDING)
  ) rolling;

  IF active OR quiet_at IS NOT NULL THEN reasons := array_append(reasons,'busy'); END IF;
  IF model_at IS NOT NULL THEN reasons := array_append(reasons,'modelFailures'); END IF;
  IF calls_at IS NOT NULL THEN reasons := array_append(reasons,'platformCalls'); END IF;
  IF tokens_at IS NOT NULL THEN reasons := array_append(reasons,'platformTokens'); END IF;
  IF spacing_at IS NOT NULL THEN reasons := array_append(reasons,'platformInterval'); END IF;
  RETURN jsonb_build_object('checkedAt',moment,'reasons',reasons,'reservation',cost,
    'remainingCalls',greatest(0,call_limit-calls),'callLimit',call_limit,
    'remainingTokens',greatest(0,token_limit-tokens),'tokenLimit',token_limit,
    'retryAt',CASE WHEN NOT active THEN greatest(quiet_at,model_at,calls_at,tokens_at,spacing_at) END);
END $$;
REVOKE ALL ON FUNCTION workbench_scope.memory_platform(text,boolean,uuid,timestamptz,boolean) FROM PUBLIC;

-- Only the selected eligible account is checked. Never return individual ledger rows.
CREATE FUNCTION workbench_admin.memory_trial_diagnostics(token text,w uuid,isolated boolean,allow_expansion boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE settings record; moment timestamptz := statement_timestamp();
BEGIN
  PERFORM workbench_admin.require_operator(token);
  SELECT m.organizer,m.semantic INTO settings FROM workbench_scope.trial_workspaces t
    JOIN public.memory_settings m ON m.workspace_id=t.id WHERE t.id=w;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'standard',workbench_scope.memory_platform(settings.organizer,isolated,w,moment,false),
    'expanded',CASE WHEN allow_expansion AND settings.semantic
      THEN workbench_scope.memory_platform(settings.organizer,isolated,w,moment,true) END);
END $$;
REVOKE ALL ON FUNCTION workbench_admin.memory_trial_diagnostics(text,uuid,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.memory_trial_diagnostics(text,uuid,boolean,boolean) TO workbench_web;

-- Retain normal admission, concurrency and spending limits for every dispatch.
CREATE OR REPLACE FUNCTION workbench_scope.memory_admit(project uuid, model_name text, batch uuid, expanded boolean, isolated boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid := workbench_scope.workspace(); moment timestamptz; month_start date; lim jsonb; usage record;
  trial workbench_scope.memory_trials%ROWTYPE;
  ticket uuid := nullif(current_setting('workbench.memory_trial',true),'')::uuid;
  platform jsonb; reason text; cost integer;
BEGIN
  IF expanded IS NULL OR isolated IS NULL OR model_name IS NULL OR
    NOT EXISTS(SELECT FROM public.memory_settings WHERE workspace_id=w AND enabled AND organizer=model_name
      AND (NOT expanded OR semantic)) THEN RETURN 'disabled'; END IF;
  IF w IS NULL OR NOT pg_try_advisory_xact_lock(421816,1) THEN
    RETURN CASE WHEN ticket IS NULL THEN 'busy' ELSE 'dispatchBusy' END;
  END IF;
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
  platform := workbench_scope.memory_platform(model_name,isolated,trial.workspace,moment,expanded);
  reason := platform->'reasons'->>0;
  IF reason IS NOT NULL THEN
    -- The periodic sweep stops on a platform block. Manual results also feed the audit log.
    IF ticket IS NULL AND reason<>'busy' THEN RETURN 'global'; END IF;
    RETURN reason;
  END IF;
  cost := (platform->>'reservation')::integer;
  SELECT count(*) FILTER (WHERE workspace_id=w) AS own,
    sum(charged_tokens) FILTER (WHERE workspace_id=w) AS own_tokens,
    max(created_at) FILTER (WHERE workspace_id=w) AS own_last,
    max(created_at) FILTER (WHERE workspace_id=w AND memory_project IS NOT DISTINCT FROM project) AS scope_last
    INTO usage FROM workbench_usage.ledger WHERE run_type='memory' AND created_at>moment-interval '24 hours';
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
