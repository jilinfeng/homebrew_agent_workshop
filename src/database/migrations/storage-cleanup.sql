CREATE TABLE workbench_resource.retention (
  singleton boolean PRIMARY KEY CHECK (singleton),
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  days jsonb NOT NULL
);
INSERT INTO workbench_resource.retention(singleton,days) VALUES
  (true,'{"temporary":7,"runtime":7,"staging":7,"images":30,"artifacts":90,"traces":90}');

CREATE TABLE workbench_resource.cleanups (
  id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES public.p1_workspaces(id),
  version uuid NOT NULL, kind text NOT NULL, previewed timestamptz NOT NULL,
  digest text NOT NULL, status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
  claim_xid xid8,
  removed int NOT NULL DEFAULT 0, bytes bigint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX cleanup_pending ON workbench_resource.cleanups(workspace_id) WHERE status='pending';
CREATE INDEX cleanup_history ON workbench_resource.cleanups(workspace_id,created_at DESC);

CREATE FUNCTION workbench_admin.retention_settings(tok text, ws uuid, expected uuid DEFAULT NULL,
  settings jsonb DEFAULT NULL, note text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE op record; prior workbench_resource.retention; rev uuid;
BEGIN
  SELECT * INTO op FROM workbench_admin.require_operator(tok);
  IF settings IS NOT NULL THEN
    SELECT * INTO prior FROM workbench_resource.retention FOR UPDATE;
    IF prior.version IS DISTINCT FROM expected THEN RETURN NULL; END IF;
    IF NOT (settings ?& ARRAY(SELECT jsonb_object_keys(prior.days))) OR
      EXISTS (SELECT FROM jsonb_each(settings) e WHERE NOT (prior.days ? e.key) OR
        jsonb_typeof(e.value)<>'number' OR e.value::text !~ '^[1-9][0-9]{0,3}$' OR e.value::int>3650)
      OR coalesce(length(trim(note)),0) NOT BETWEEN 1 AND 500 THEN RAISE invalid_parameter_value; END IF;
    UPDATE workbench_resource.retention SET days=settings,version=gen_random_uuid() RETURNING version INTO rev;
    INSERT INTO workbench_admin.audit(operator_id,operator_email,action,reason,change_summary,result)
      VALUES(op.operator_id,op.email,'storageRetention',note,jsonb_build_object('before',prior.days,'after',settings,'afterVersion',rev),'succeeded');
  END IF;
  RETURN (SELECT jsonb_build_object('version',version,'days',days,'history',coalesce((
    SELECT jsonb_agg(item ORDER BY item.created DESC) FROM (
      SELECT id,kind,status,created_at AS created,removed,bytes FROM workbench_resource.cleanups
      WHERE workspace_id=ws ORDER BY created_at DESC LIMIT 10) item),'[]')) FROM workbench_resource.retention);
END $$;

-- Private metadata only. No titles, message bodies, tool arguments or arbitrary path input.
CREATE FUNCTION workbench_resource.cleanup_snapshot(ws uuid, category text, stamp timestamptz)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cfg workbench_resource.retention; cutoff timestamptz; refs jsonb; candidates jsonb; busy boolean;
BEGIN
  SELECT * INTO cfg FROM workbench_resource.retention;
  IF NOT (cfg.days ? category) OR NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=ws)
    THEN RAISE invalid_parameter_value; END IF;
  cutoff := stamp - make_interval(days=>(cfg.days->>category)::int);
  busy := EXISTS (SELECT FROM public.p1_runs WHERE workspace_id=ws AND
    (status NOT IN ('completed','failed','cancelled') OR resource_active OR artifact_delivery IS NOT NULL
      OR approval_resume IS NOT NULL OR approval_executing))
    OR EXISTS (SELECT FROM public.p2_runs WHERE workspace_id=ws AND
      (status IN ('queued','running','publishing') OR resource_active OR artifact_delivery IS NOT NULL))
    OR EXISTS (SELECT FROM public.p5_chat_sandbox_slots WHERE workspace_id=ws AND active);
  IF NOT busy THEN
    IF category='images' THEN
      SELECT jsonb_agg(DISTINCT sha256) INTO refs FROM public.p1_chat_images WHERE workspace_id=ws;
    ELSIF category='artifacts' THEN
      SELECT jsonb_agg(DISTINCT key) INTO refs FROM (
        SELECT id AS key FROM public.artifacts WHERE workspace_id=ws
        UNION ALL SELECT unnest(input_artifacts) FROM public.p1_runs WHERE workspace_id=ws
        UNION ALL SELECT unnest(input_artifacts) FROM public.p2_tasks WHERE workspace_id=ws
        UNION ALL SELECT unnest(input_artifacts) FROM public.p2_runs WHERE workspace_id=ws
        UNION ALL SELECT id FROM public.p5_chat_artifact_staging WHERE workspace_id=ws) a;
    ELSIF category='runtime' THEN
      SELECT jsonb_agg(session_file) INTO refs FROM public.p1_sessions WHERE workspace_id=ws AND session_file IS NOT NULL;
    ELSIF category='traces' THEN
      SELECT jsonb_agg(t ORDER BY id) INTO candidates FROM (
        SELECT id,pg_column_size(context_trace) AS bytes,xmin::text AS revision FROM workbench_usage.ledger
        WHERE workspace_id=ws AND context_trace IS NOT NULL AND run_type IN ('chat','automation')
          AND state IN ('settled','released') AND settled_at<cutoff ORDER BY id LIMIT 101) t;
    ELSIF category='staging' THEN
      SELECT jsonb_agg(t ORDER BY id) INTO candidates FROM (
        SELECT id,size AS bytes,xmin::text AS revision FROM public.p5_chat_artifact_staging
        WHERE workspace_id=ws AND staged_at<cutoff ORDER BY id LIMIT 101) t;
    ELSIF category='temporary' THEN
      SELECT jsonb_agg(t ORDER BY id) INTO candidates FROM (
        SELECT s.id,s.xmin::text || ':' || coalesce((SELECT md5(string_agg(r.id::text || ':' || r.xmin::text,',' ORDER BY r.id))
          FROM public.p1_runs r WHERE r.session_id=s.id),'') AS revision,pg_column_size(s) +
          coalesce((SELECT sum(pg_column_size(r)) FROM public.p1_runs r WHERE r.session_id=s.id),0) +
          coalesce((SELECT sum(pg_column_size(e)) FROM public.p1_runs r JOIN public.p1_events e ON e.run_id=r.id WHERE r.session_id=s.id),0) AS bytes
        FROM public.p1_sessions s WHERE s.workspace_id=ws AND s.temporary AND greatest(s.updated_at,s.last_finished)<cutoff
          AND NOT EXISTS (SELECT FROM public.artifacts WHERE session_id=s.id)
          AND NOT EXISTS (SELECT FROM public.p2_runs WHERE chat_id=s.id)
          AND NOT EXISTS (SELECT FROM public.p5_chat_artifact_staging WHERE session_id=s.id)
          AND NOT EXISTS (SELECT FROM public.p1_runs r WHERE r.session_id=s.id AND
            (r.created_at>=cutoff OR r.approval IS NOT NULL OR
             EXISTS (SELECT FROM public.p2_runs WHERE execution_id=r.id) OR
             EXISTS (SELECT FROM public.memory_pending WHERE run_id=r.id) OR
             EXISTS (SELECT FROM public.p3_memories WHERE source_run=r.id OR evidence @> ARRAY[r.id]) OR
             EXISTS (SELECT FROM workbench_ops.host_actions WHERE run_id=r.id AND finished_at IS NULL)))
        ORDER BY s.id LIMIT 101) t;
    END IF;
  END IF;
  RETURN jsonb_build_object('version',cfg.version,'busy',busy,'cutoff',floor(extract(epoch FROM cutoff)*1000),
    'refs',coalesce(refs,'[]'),'items',coalesce(candidates,'[]'),
    'fingerprint',encode(sha256(convert_to(jsonb_build_array(ws,category,cfg.version,candidates)::text,'UTF8')),'hex'));
END $$;

CREATE FUNCTION workbench_admin.cleanup_preview(tok text,ws uuid,category text,stamp timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(tok);
  RETURN workbench_resource.cleanup_snapshot(ws,category,stamp);
END $$;

CREATE FUNCTION workbench_admin.queue_cleanup(tok text,ws uuid,batch uuid,rev uuid,category text,stamp timestamptz,
  fingerprint text,note text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE op record;
BEGIN
  SELECT * INTO op FROM workbench_admin.require_operator(tok);
  IF EXISTS (SELECT FROM workbench_resource.cleanups WHERE id=batch AND workspace_id=ws AND digest=fingerprint)
    THEN RETURN batch; END IF;
  IF stamp NOT BETWEEN now()-interval '10 minutes' AND now()+interval '5 seconds'
    OR NOT EXISTS (SELECT FROM workbench_resource.retention WHERE version=rev AND days ? category)
    OR coalesce(length(trim(note)),0) NOT BETWEEN 1 AND 500 THEN RETURN NULL; END IF;
  INSERT INTO workbench_resource.cleanups(id,workspace_id,version,kind,previewed,digest)
    VALUES(batch,ws,rev,category,stamp,fingerprint) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,run_id,action,reason,change_summary,result)
    VALUES(op.operator_id,op.email,ws,batch,'storageCleanup',note,jsonb_build_object('kind',category,'version',rev),'requested');
  RETURN batch;
END $$;

-- Commit the file intent separately before unlink. A rollback cannot erase it.
-- Updating the request audit avoids touching the batch row locked by claim_cleanup.
CREATE FUNCTION workbench_scope.begin_file_cleanup(batch uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE workbench_admin.audit a SET change_summary=a.change_summary || jsonb_build_object('started',clock_timestamp())
    FROM workbench_resource.cleanups c
    WHERE a.run_id=batch AND a.action='storageCleanup' AND NOT a.change_summary ? 'started'
      AND c.id=batch AND c.workspace_id=a.workspace_id AND c.status='pending'
      AND c.kind IN ('runtime','images','artifacts') AND c.previewed>clock_timestamp()-interval '10 minutes';
  RETURN FOUND;
END $$;

-- The worker holds the batch row, retention version and storage lock until commit.
CREATE FUNCTION workbench_scope.claim_cleanup() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE job workbench_resource.cleanups; snap jsonb;
BEGIN
  SELECT * INTO job FROM workbench_resource.cleanups WHERE status='pending'
    ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE workbench_resource.cleanups SET claim_xid=pg_current_xact_id() WHERE id=job.id;
  IF EXISTS (SELECT FROM workbench_admin.audit WHERE run_id=job.id AND action='storageCleanup' AND change_summary ? 'started') THEN
    RETURN to_jsonb(job) || '{"interrupted":true}'::jsonb;
  END IF;
  PERFORM FROM workbench_resource.retention FOR SHARE;
  IF job.previewed > now()-interval '10 minutes'
    AND pg_try_advisory_xact_lock_shared(421809)
    AND pg_try_advisory_xact_lock(hashtextextended(job.workspace_id::text,421809)) THEN
    IF job.kind='temporary' THEN
      BEGIN
        PERFORM FROM public.p1_sessions WHERE workspace_id=job.workspace_id AND temporary FOR UPDATE NOWAIT;
        PERFORM FROM public.p1_runs r JOIN public.p1_sessions s ON s.id=r.session_id
          WHERE s.workspace_id=job.workspace_id AND s.temporary FOR UPDATE OF r NOWAIT;
      EXCEPTION WHEN lock_not_available THEN
        RETURN to_jsonb(job) || jsonb_build_object('snapshot',NULL);
      END;
    END IF;
    snap := workbench_resource.cleanup_snapshot(job.workspace_id,job.kind,job.previewed);
  END IF;
  RETURN to_jsonb(job) || jsonb_build_object('snapshot',snap);
END $$;

CREATE FUNCTION workbench_scope.finish_cleanup(batch uuid, outcome text, manifest jsonb, n int, amount bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE job workbench_resource.cleanups; current_plan jsonb; affected int;
BEGIN
  SELECT * INTO STRICT job FROM workbench_resource.cleanups WHERE id=batch AND status='pending' FOR UPDATE;
  IF job.claim_xid IS DISTINCT FROM pg_current_xact_id() THEN RAISE insufficient_privilege; END IF;
  IF outcome NOT IN ('completed','stale','failed','interrupted') OR n NOT BETWEEN 0 AND 100 OR amount<0
    THEN RAISE invalid_parameter_value; END IF;
  IF outcome='completed' AND job.kind IN ('temporary','traces','staging') THEN
    current_plan := workbench_resource.cleanup_snapshot(job.workspace_id,job.kind,job.previewed);
    IF (current_plan->>'busy')::boolean OR (current_plan->>'fingerprint') IS DISTINCT FROM job.digest
      OR current_plan->'items' IS DISTINCT FROM manifest OR (current_plan->>'version')::uuid<>job.version
      OR job.previewed<clock_timestamp()-interval '10 minutes' OR n NOT BETWEEN 1 AND 100
      OR n<>least(100,jsonb_array_length(manifest))
      OR amount IS DISTINCT FROM (SELECT sum((e->>'bytes')::bigint) FROM (SELECT e FROM jsonb_array_elements(manifest) e LIMIT 100) d) THEN RAISE serialization_failure; END IF;
    IF job.kind='temporary' THEN
      DELETE FROM public.p1_sessions WHERE workspace_id=job.workspace_id AND temporary
        AND id IN (SELECT (e->>'id')::uuid FROM jsonb_array_elements(manifest) e LIMIT 100);
    ELSIF job.kind='traces' THEN
      UPDATE workbench_usage.ledger SET context_trace=NULL WHERE workspace_id=job.workspace_id
        AND id IN (SELECT (e->>'id')::uuid FROM jsonb_array_elements(manifest) e LIMIT 100);
    ELSE
      DELETE FROM public.p5_chat_artifact_staging WHERE workspace_id=job.workspace_id
        AND id IN (SELECT (e->>'id')::uuid FROM jsonb_array_elements(manifest) e LIMIT 100);
    END IF;
    GET DIAGNOSTICS affected=ROW_COUNT;
    IF affected<>n THEN RAISE serialization_failure; END IF;
  END IF;
  UPDATE workbench_resource.cleanups SET status=outcome,removed=n,bytes=amount,finished_at=clock_timestamp() WHERE id=batch;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,run_id,action,reason,change_summary,result)
    SELECT operator_id,operator_email,workspace_id,batch,'storageResult',reason,
      change_summary || jsonb_build_object('removed',n,'bytes',amount,'status',outcome),
      CASE WHEN outcome='completed' THEN 'succeeded' ELSE 'failed' END
    FROM workbench_admin.audit WHERE action='storageCleanup' AND run_id=batch;
END $$;

REVOKE ALL ON FUNCTION workbench_resource.cleanup_snapshot(uuid,text,timestamptz),
  workbench_admin.retention_settings(text,uuid,uuid,jsonb,text),
  workbench_admin.cleanup_preview(text,uuid,text,timestamptz),
  workbench_admin.queue_cleanup(text,uuid,uuid,uuid,text,timestamptz,text,text),
  workbench_scope.begin_file_cleanup(uuid),workbench_scope.claim_cleanup(),workbench_scope.finish_cleanup(uuid,text,jsonb,int,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.retention_settings(text,uuid,uuid,jsonb,text),
  workbench_admin.cleanup_preview(text,uuid,text,timestamptz),
  workbench_admin.queue_cleanup(text,uuid,uuid,uuid,text,timestamptz,text,text) TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_scope.begin_file_cleanup(uuid),workbench_scope.claim_cleanup(),workbench_scope.finish_cleanup(uuid,text,jsonb,int,bigint) TO workbench_worker;
