CREATE OR REPLACE FUNCTION workbench_resource.run_limits(target uuid, automation boolean) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT '{"queue":2,"concurrency":1,"globalConcurrency":2,"chatSeconds":300,"automationSeconds":140,
    "cpuMillis":1000}'::jsonb ||
    CASE WHEN automation THEN '{"memoryMiB":256,"pids":64,"tmpMiB":4,"tmpInodes":64,"bashSeconds":8}'::jsonb
    ELSE '{"memoryMiB":512,"pids":128,"tmpMiB":128,"tmpInodes":4096,"bashSeconds":30}'::jsonb END
    || CASE WHEN automation THEN (p.limits || coalesce(w.limits,'{}')) - ARRAY['tmpMiB','tmpInodes','bashSeconds']
       ELSE p.limits || coalesce(w.limits,'{}') END
  FROM workbench_resource.policies p LEFT JOIN workbench_resource.policies w ON w.workspace_id=target
  WHERE p.workspace_id IS NULL
$$;

REVOKE EXECUTE ON FUNCTION workbench_resource.run_limits(uuid,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION workbench_resource.effective(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT workbench_resource.run_limits(target,false)
$$;

CREATE OR REPLACE FUNCTION workbench_scope.reserve_run_resource(kind text,target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ws uuid := workbench_scope.workspace(); policy jsonb; used jsonb; held boolean; delegated boolean;
BEGIN
  IF kind='chat' THEN
    SELECT resource_active INTO held FROM public.p1_runs WHERE id=target AND workspace_id=ws
      AND status IN ('queued','running') AND NOT cancel_requested FOR UPDATE;
    SELECT EXISTS (SELECT FROM public.p2_runs WHERE execution_id=target AND workspace_id=ws) INTO delegated;
  ELSIF kind='automation' THEN
    SELECT resource_active INTO held FROM public.p2_runs WHERE id=target AND workspace_id=ws AND execution_id IS NULL
      AND status IN ('queued','running') AND NOT cancel_requested FOR UPDATE;
    delegated := true;
  END IF;
  IF held IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(421807);
  policy := workbench_resource.run_limits(ws,delegated);
  IF NOT held THEN
    used := workbench_resource.occupancy(ws);
    IF (used->>'active')::bigint >= (policy->>'concurrency')::int
      OR (used->>'globalActive')::bigint >= (policy->>'globalConcurrency')::int THEN RETURN NULL; END IF;
    IF kind='chat' THEN
      UPDATE public.p1_runs SET resource_active=true WHERE id=target;
    ELSE
      UPDATE public.p2_runs SET resource_active=true WHERE id=target;
    END IF;
  END IF;
  RETURN policy || jsonb_build_object('seconds',policy->CASE WHEN delegated THEN 'automationSeconds' ELSE 'chatSeconds' END);
END $$;

CREATE OR REPLACE FUNCTION workbench_admin.save_resource_policy(session_token text,target uuid,expected uuid,expected_platform uuid,
  policy jsonb,note text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record; active workbench_resource.policies; platform_version uuid; next_version uuid;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' OR note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 500 OR note ~ '[[:cntrl:]]' THEN
    RETURN '{"error":"invalidResourcePolicy"}'; END IF;
  IF EXISTS (
    SELECT FROM jsonb_each(policy) v LEFT JOIN (VALUES
      ('queue',1,1000::bigint),('globalQueue',1,10000),('concurrency',1,32),('globalConcurrency',1,64),
      ('chatSeconds',1,900),('automationSeconds',1,180),('cpuMillis',100,8000),('memoryMiB',64,8192),('pids',16,1024),
      ('tmpMiB',4,512),('tmpInodes',64,8192),('bashSeconds',1,300),
      ('storageBytes',0,1099511627776)
    ) AS bounds(key,minimum,maximum) USING(key)
    WHERE bounds.key IS NULL OR (target IS NOT NULL AND key IN ('globalQueue','globalConcurrency'))
      OR CASE WHEN jsonb_typeof(value)='number' AND value::text ~ '^[0-9]{1,13}$'
        THEN (value::text)::bigint NOT BETWEEN minimum AND maximum ELSE true END
  ) THEN RETURN '{"error":"invalidResourcePolicy"}'; END IF;
  IF target IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN '{"error":"notFound"}'; END IF;
  PERFORM pg_advisory_xact_lock(421807);
  IF target IS NULL THEN
    PERFORM pg_advisory_xact_lock(421809);
  ELSE
    PERFORM pg_advisory_xact_lock_shared(421809);
    PERFORM pg_advisory_xact_lock(hashtextextended(target::text,421809));
  END IF;
  SELECT * INTO active FROM workbench_resource.policies WHERE workspace_id IS NOT DISTINCT FROM target;
  SELECT version INTO platform_version FROM workbench_resource.policies WHERE workspace_id IS NULL;
  IF (target IS NOT NULL AND active.version IS DISTINCT FROM expected) OR platform_version IS DISTINCT FROM expected_platform
    THEN RETURN '{"error":"staleResourcePolicy"}'; END IF;
  IF coalesce(active.limits,'{}')=policy THEN RETURN jsonb_build_object('version',active.version); END IF;
  INSERT INTO workbench_resource.policies(workspace_id,limits) VALUES(target,policy)
    ON CONFLICT(workspace_id) DO UPDATE SET limits=excluded.limits,version=excluded.version RETURNING version INTO next_version;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,'resource_policy',note,
      jsonb_build_object('before',coalesce(active.limits,'{}'),'after',policy,'afterVersion',next_version),'succeeded');
  RETURN jsonb_build_object('version',next_version);
END $$;

CREATE OR REPLACE FUNCTION workbench_scope.record_resource_denial(kind text,target uuid,reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ws uuid := workbench_scope.workspace(); run record;
BEGIN
  IF ws IS NULL OR kind NOT IN ('chat','automation') OR target IS NULL THEN RETURN; END IF;
  IF session_user='workbench_web' AND (ws IS DISTINCT FROM workbench_scope.user_workspace()
    OR reason NOT IN ('resourceWorkspaceQueueFull','resourceGlobalQueueFull')) THEN RETURN; END IF;
  IF reason NOT IN ('resourceWorkspaceQueueFull','resourceGlobalQueueFull','resourceStorageFull',
    'resourceSandboxInodesFull','resourceSandboxStorageFull','resourceMemoryFull','resourcePidsFull') THEN RETURN; END IF;
  IF reason NOT IN ('resourceWorkspaceQueueFull','resourceGlobalQueueFull') THEN
    SELECT * INTO run FROM workbench_usage.execution(kind,target);
    IF NOT FOUND THEN RETURN; END IF;
    kind := run.run_type;
    target := run.run_id;
  END IF;
  INSERT INTO workbench_resource.denials(workspace_id,kind,id,error) VALUES(ws,kind,target,reason)
    ON CONFLICT ON CONSTRAINT denials_pkey DO NOTHING;
END $$;
