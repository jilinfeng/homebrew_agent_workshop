-- Existing settings, in-flight deliveries and history remain attached to Feishu.
ALTER TABLE p5_notification_settings DROP CONSTRAINT p5_notification_settings_pkey,
  ADD COLUMN channel text NOT NULL DEFAULT 'feishu' CHECK (channel IN ('feishu','telegram'));
ALTER TABLE p5_notification_settings ADD PRIMARY KEY (workspace_id,channel);
ALTER TABLE p5_notifications DROP CONSTRAINT p5_notifications_channel_check,
  ADD CHECK (channel IN ('feishu','telegram'));
INSERT INTO workbench_config.revisions(document)
SELECT jsonb_set(document,'{capabilities,telegram}','false'::jsonb) FROM workbench_config.head(NULL);

CREATE TABLE public.p5_telegram_credentials (
  workspace_id uuid PRIMARY KEY REFERENCES public.p1_workspaces(id) ON DELETE CASCADE,
  ciphertext text,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  verified boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL
);
ALTER TABLE public.p5_telegram_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY telegram_worker_scope ON public.p5_telegram_credentials FOR SELECT TO workbench_worker
  USING (workspace_id = (SELECT workbench_scope.workspace()));
GRANT SELECT ON public.p5_telegram_credentials TO workbench_worker;

CREATE OR REPLACE FUNCTION workbench_admin.credential_rows(target uuid)
RETURNS TABLE(kind text, revision uuid, enabled boolean, ciphertext text)
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT c.model,c.revision,c.enabled,c.ciphertext FROM public.p5_model_credentials c WHERE c.workspace_id=target
  UNION ALL SELECT 'context7',c.revision,c.enabled,c.credential FROM public.p3_context7 c WHERE c.workspace_id=target
  UNION ALL SELECT 'feishu',c.revision,c.enabled,c.ciphertext FROM public.p5_feishu_credentials c WHERE c.workspace_id=target
  UNION ALL SELECT 'telegram',c.revision,c.enabled,c.ciphertext FROM public.p5_telegram_credentials c WHERE c.workspace_id=target
$$;

CREATE OR REPLACE FUNCTION workbench_admin.credentials(session_token text, target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN NULL; END IF;
  RETURN coalesce((SELECT jsonb_object_agg(c.kind, jsonb_build_object('revision',c.revision,'enabled',c.enabled,
    'configured', c.ciphertext IS NOT NULL) ||
    CASE WHEN c.kind='telegram' THEN jsonb_build_object('verified',EXISTS (
      SELECT FROM public.p5_telegram_credentials t WHERE t.workspace_id=target AND t.verified AND t.revision=c.revision
    )) ELSE '{}'::jsonb END) FROM workbench_admin.credential_rows(target) c), '{}'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION workbench_admin.credential_for_test(session_token text, target uuid, provider text)
RETURNS TABLE(revision uuid, enabled boolean, ciphertext text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY SELECT c.revision,c.enabled,c.ciphertext FROM workbench_admin.credential_rows(target) c WHERE c.kind=provider
    AND (provider NOT IN ('telegram','feishu') OR (workbench_config.effective(target)->'capabilities'->>provider)::boolean);
END $$;

CREATE OR REPLACE FUNCTION workbench_admin.audit_credential_test(session_token text, target uuid, provider text, version uuid, connected boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF provider='telegram' AND connected THEN
    UPDATE public.p5_telegram_credentials SET verified=true WHERE workspace_id=target AND revision=version AND enabled;
  END IF;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,'credential_test','连接测试',
      jsonb_build_object('provider',provider,'afterVersion',version),CASE WHEN connected THEN 'succeeded' ELSE 'failed' END);
END $$;

CREATE OR REPLACE FUNCTION workbench_admin.change_credential(session_token text, target uuid, provider text, expected uuid,
  operation text, encrypted text, note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE operator record; previous record; revision_id uuid := gen_random_uuid();
  next_ciphertext text; next_enabled boolean;
BEGIN
  SELECT * INTO operator FROM workbench_admin.require_operator(session_token);
  IF provider NOT IN ('qwen','deepseek','glm','context7','feishu','telegram') OR operation NOT IN ('bind','rotate','enable','disable','revoke')
    OR note IS NULL OR length(btrim(note)) NOT BETWEEN 1 AND 500 OR note ~ '[[:cntrl:]]' THEN
    RETURN '{"error":"invalidCredential"}';
  END IF;
  IF NOT EXISTS (SELECT FROM public.p1_workspaces WHERE id=target) THEN RETURN '{"error":"notFound"}'; END IF;
  PERFORM pg_advisory_xact_lock_shared(421805, 0);
  PERFORM pg_advisory_xact_lock(hashtextextended(target::text, 421805));
  SELECT * INTO previous FROM workbench_admin.credential_rows(target) c WHERE c.kind=provider;
  IF previous.revision IS DISTINCT FROM expected THEN RETURN '{"error":"staleConfiguration"}'; END IF;
  IF (operation='bind' AND previous.ciphertext IS NOT NULL) OR
    (operation IN ('rotate','enable','disable','revoke') AND previous.ciphertext IS NULL) OR
    (operation IN ('bind','rotate') AND encrypted IS NULL) THEN RETURN '{"error":"invalidCredentialState"}'; END IF;
  next_ciphertext := CASE WHEN operation IN ('bind','rotate') THEN encrypted WHEN operation='revoke' THEN NULL ELSE previous.ciphertext END;
  next_enabled := CASE WHEN operation IN ('disable','revoke') THEN false WHEN operation IN ('bind','enable') THEN true ELSE previous.enabled END;
  IF provider='context7' THEN
    INSERT INTO public.p3_context7(workspace_id,enabled,credential,revision) VALUES(target,next_enabled,next_ciphertext,revision_id)
      ON CONFLICT (workspace_id) DO UPDATE SET enabled=excluded.enabled,credential=excluded.credential,revision=excluded.revision;
  ELSIF provider='telegram' THEN
    INSERT INTO public.p5_telegram_credentials(workspace_id,enabled,ciphertext,revision)
      VALUES(target,next_enabled,next_ciphertext,revision_id)
      ON CONFLICT (workspace_id) DO UPDATE SET enabled=excluded.enabled,ciphertext=excluded.ciphertext,
        revision=excluded.revision,verified=false;
    DELETE FROM public.p5_notification_settings WHERE workspace_id=target AND channel='telegram';
  ELSIF provider='feishu' THEN
    INSERT INTO public.p5_feishu_credentials(workspace_id,enabled,ciphertext,revision) VALUES(target,next_enabled,next_ciphertext,revision_id)
      ON CONFLICT (workspace_id) DO UPDATE SET enabled=excluded.enabled,ciphertext=excluded.ciphertext,revision=excluded.revision;
  ELSE
    INSERT INTO public.p5_model_credentials(workspace_id,model,enabled,ciphertext,revision) VALUES(target,provider,next_enabled,next_ciphertext,revision_id)
      ON CONFLICT (workspace_id,model) DO UPDATE SET enabled=excluded.enabled,ciphertext=excluded.ciphertext,revision=excluded.revision;
  END IF;
  IF provider IN ('qwen','deepseek','glm') AND operation IN ('rotate','disable','revoke') THEN
    UPDATE public.p1_runs r SET approval_revoked=true
      WHERE r.workspace_id=target AND r.model=provider AND r.status='running' AND r.approval IS NOT NULL
        AND NOT r.approval_executing AND NOT r.approval_revoked;
  END IF;
  INSERT INTO workbench_admin.audit(operator_id,operator_email,workspace_id,action,reason,change_summary,result)
    VALUES(operator.operator_id,operator.email,target,'credential_'||operation,note,
      jsonb_build_object('provider',provider,'beforeVersion',previous.revision,'afterVersion',revision_id,'enabled',next_enabled),'succeeded');
  RETURN jsonb_build_object('revision',revision_id,'enabled',next_enabled,'configured',next_ciphertext IS NOT NULL);
END $$;

CREATE VIEW workbench_notifications.destinations AS
  SELECT workspace_id,'feishu'::text AS channel,revision FROM public.p5_feishu_credentials
    WHERE enabled AND ciphertext IS NOT NULL
  UNION ALL SELECT workspace_id,'telegram',revision FROM public.p5_telegram_credentials
    WHERE enabled AND verified AND ciphertext IS NOT NULL;

CREATE FUNCTION workbench_notifications.active(target uuid, provider text, version uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT EXISTS (SELECT FROM workbench_notifications.destinations d
    WHERE d.workspace_id=target AND d.channel=provider AND d.revision=version
    AND (workbench_config.effective(target)->'capabilities'->>provider)::boolean)
$$;

CREATE FUNCTION workbench_scope.telegram_destination() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT d.revision FROM workbench_notifications.destinations d
    WHERE d.workspace_id=workbench_scope.workspace() AND d.workspace_id=workbench_scope.user_workspace()
      AND d.channel='telegram' AND workbench_notifications.active(d.workspace_id,d.channel,d.revision)
$$;

CREATE OR REPLACE FUNCTION workbench_notifications.subscribed(target uuid, event_type text, provider text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT coalesce(
    (SELECT CASE event_type WHEN 'approval' THEN approvals WHEN 'failed' THEN failures ELSE completions END
      FROM public.p5_notification_settings WHERE workspace_id=target AND channel=provider),
    provider='feishu' AND event_type IN ('approval','failed')
  )
$$;

CREATE OR REPLACE FUNCTION workbench_notifications.enqueue(target uuid, run_kind text, run_id uuid, chat_id uuid,
  execution_id uuid, event_type text, approval_id uuid) RETURNS void
LANGUAGE sql SET search_path=pg_catalog AS $$
  INSERT INTO public.p5_notifications(workspace_id, channel, destination_revision, kind, run_id, chat_id,
    execution_id, event_id, event_type, approval_id)
  SELECT target, c.channel, c.revision, run_kind, run_id, chat_id, execution_id,
    CASE WHEN approval_id IS NOT NULL THEN 'approval/' || approval_id::text
      ELSE run_kind || '/' || run_id::text || '/' || event_type END,
    event_type, approval_id
  FROM workbench_notifications.destinations c
  WHERE c.workspace_id=target
    AND workbench_notifications.subscribed(target,event_type,c.channel)
    AND (workbench_config.effective(target)->'capabilities'->>c.channel)::boolean
  ON CONFLICT (workspace_id,channel,event_id) DO NOTHING
$$;

-- Closing a subscription is final for queued events, even if it is reopened
-- before the next retry. In-flight requests retain their own settlement.
CREATE FUNCTION workbench_notifications.stop_unsubscribed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.p5_notifications SET status='skipped',result_code='unsubscribed',
    next_attempt_at=NULL,finished_at=clock_timestamp()
  WHERE workspace_id=NEW.workspace_id AND channel=NEW.channel AND status IN ('pending','retrying')
    AND NOT CASE event_type WHEN 'approval' THEN NEW.approvals WHEN 'failed' THEN NEW.failures ELSE NEW.completions END;
  RETURN NEW;
END $$;
CREATE TRIGGER stop_unsubscribed AFTER INSERT OR UPDATE ON public.p5_notification_settings
  FOR EACH ROW EXECUTE FUNCTION workbench_notifications.stop_unsubscribed();

CREATE FUNCTION workbench_notifications.stop_disabled() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.p5_notifications SET status='skipped',result_code='destinationUnavailable',
    next_attempt_at=NULL,finished_at=clock_timestamp()
  WHERE (NEW.workspace_id IS NULL OR workspace_id=NEW.workspace_id) AND status IN ('pending','retrying')
    AND NOT coalesce((NEW.document->'capabilities'->>channel)::boolean,NEW.workspace_id IS NOT NULL);
  RETURN NEW;
END $$;
CREATE TRIGGER stop_disabled AFTER INSERT ON workbench_config.revisions
  FOR EACH ROW EXECUTE FUNCTION workbench_notifications.stop_disabled();

CREATE OR REPLACE FUNCTION workbench_scope.claim_notification(provider text) RETURNS SETOF public.p5_notifications
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE delivery public.p5_notifications;
BEGIN
  -- An abandoned in-flight POST has no confirmed result. Never resend it automatically.
  WITH expired AS (
    SELECT id FROM public.p5_notifications WHERE channel=provider AND status='sending' AND lease_until <= clock_timestamp()
    ORDER BY lease_until LIMIT 20 FOR UPDATE SKIP LOCKED
  ), uncertain AS (
    UPDATE public.p5_notifications n SET status='unknown', lease_until=NULL, finished_at=clock_timestamp(),
      result_code='workerInterrupted'
    FROM expired e WHERE n.id=e.id RETURNING n.id,n.attempts,n.finished_at
  )
  UPDATE public.p5_notification_attempts a SET status='unknown', finished_at=u.finished_at, result_code='workerInterrupted'
  FROM uncertain u WHERE a.notification_id=u.id AND a.attempt=u.attempts;

  UPDATE public.p5_notifications SET status='sending', attempts=attempts+1, next_attempt_at=NULL,
    lease_until=clock_timestamp()+interval '60 seconds'
  WHERE id=(SELECT id FROM public.p5_notifications WHERE channel=provider AND status IN ('pending','retrying') AND next_attempt_at<=clock_timestamp()
    ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING * INTO delivery;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO public.p5_notification_attempts(notification_id,workspace_id,attempt,status)
    VALUES(delivery.id,delivery.workspace_id,delivery.attempts,'sending');
  RETURN NEXT delivery;
END $$;

-- During a rolling upgrade, legacy Workers must never claim a Telegram job.
CREATE OR REPLACE FUNCTION workbench_scope.claim_notification() RETURNS SETOF public.p5_notifications
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT * FROM workbench_scope.claim_notification('feishu')
$$;

CREATE OR REPLACE FUNCTION workbench_scope.notification_eligibility(target uuid, attempt_no integer) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE delivery public.p5_notifications;
BEGIN
  SELECT * INTO delivery FROM public.p5_notifications WHERE id=target AND workspace_id=workbench_scope.workspace()
    AND status='sending' AND attempts=attempt_no AND lease_until>now();
  IF NOT FOUND THEN RETURN 'leaseLost'; END IF;
  IF NOT workbench_notifications.active(delivery.workspace_id,delivery.channel,delivery.destination_revision)
    THEN RETURN 'destinationUnavailable'; END IF;
  IF NOT workbench_notifications.subscribed(delivery.workspace_id,delivery.event_type,delivery.channel) THEN RETURN 'unsubscribed'; END IF;
  IF delivery.approval_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.p1_runs r
    WHERE r.id=delivery.execution_id AND r.workspace_id=delivery.workspace_id AND r.status='running'
      AND r.approval->>'id'=delivery.approval_id::text AND r.approval_decision IS NULL
      AND NOT r.cancel_requested AND NOT r.approval_revoked AND (r.approval->>'expiresAt')::timestamptz>now())
  THEN RETURN 'approvalSettled'; END IF;
  RETURN 'eligible';
END $$;

CREATE OR REPLACE FUNCTION workbench_scope.settle_notification(target uuid, attempt_no integer, outcome text, code text, retry_seconds integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE delivery public.p5_notifications; settled text; finished timestamptz := clock_timestamp();
BEGIN
  IF outcome NOT IN ('retrying','sent','failed','unknown','skipped') OR code IS NULL OR code !~ '^[a-zA-Z0-9_]{1,64}$'
  THEN RETURN false; END IF;
  settled := CASE WHEN outcome='retrying' AND attempt_no>=4 THEN 'failed' ELSE outcome END;
  UPDATE public.p5_notifications SET status=settled, lease_until=NULL, result_code=code,
    next_attempt_at=CASE WHEN settled='retrying' THEN finished+make_interval(secs => greatest(retry_seconds,2*power(3,attempt_no-1))) END,
    finished_at=CASE WHEN settled<>'retrying' THEN finished END
  WHERE id=target AND workspace_id=workbench_scope.workspace() AND status='sending'
    AND attempts=attempt_no AND lease_until>finished
  RETURNING * INTO delivery;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.p5_notification_attempts SET status=settled, finished_at=finished, result_code=code
    WHERE notification_id=delivery.id AND attempt=attempt_no;
  RETURN true;
END $$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workbench_notifications FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION workbench_scope.telegram_destination(),workbench_scope.claim_notification(text),
  workbench_scope.settle_notification(uuid,integer,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.telegram_destination() TO workbench_web;
GRANT EXECUTE ON FUNCTION workbench_scope.claim_notification(text),
  workbench_scope.settle_notification(uuid,integer,text,text,integer) TO workbench_worker;

CREATE OR REPLACE VIEW workbench_ops.connector_attempts AS
  SELECT workspace_id,connector,ok,seen_at,id::text AS evidence_id
    FROM workbench_ops.connector_observations WHERE seen_at>=now()-interval '10 minutes'
  UNION ALL
  SELECT n.workspace_id,n.channel,a.status='sent',a.finished_at,n.id::text||'/'||a.attempt::text
    FROM public.p5_notification_attempts a JOIN public.p5_notifications n ON n.id=a.notification_id
    JOIN workbench_notifications.destinations f ON f.channel=n.channel AND f.workspace_id=n.workspace_id
    WHERE a.finished_at>=now()-interval '10 minutes' AND a.status IN ('sent','failed','retrying','unknown')
      AND f.revision=n.destination_revision;

CREATE OR REPLACE FUNCTION workbench_ops.health() RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  WITH queue AS (
    SELECT r.id,r.workspace_id,r.kind,coalesce(approved.at,r.created_at) AS waiting_since
    FROM workbench_ops.runs r
    LEFT JOIN public.p1_runs c ON c.id=r.execution_id
    LEFT JOIN LATERAL (
      SELECT coalesce(e.recorded_at,now()) AS at FROM public.p1_events e
      WHERE c.status='running' AND c.approval_decision='approve' AND NOT c.approval_executing AND NOT c.approval_revoked
        AND (c.approval->>'expiresAt')::timestamptz>now() AND e.run_id=c.id
        AND e.payload->>'approvalId'=c.approval->>'id' AND e.payload->>'approvalDecision'='approve'
      ORDER BY e.seq DESC LIMIT 1
    ) approved ON true
    WHERE NOT r.cancel_requested AND NOT coalesce(c.cancel_requested,false)
      AND (r.status='queued' OR c.status='queued' OR approved.at IS NOT NULL)
      AND NOT coalesce(c.resource_active,false)
    ORDER BY waiting_since,r.id LIMIT 1
  ), ranked AS (
    SELECT *,row_number() OVER (PARTITION BY workspace_id,connector ORDER BY seen_at DESC,evidence_id DESC) AS rank
      FROM workbench_ops.connector_attempts
  ), observations AS (
    SELECT workspace_id,connector,count(*) AS observations,max(seen_at) AS last_attempt_at,
      count(*)=3 AND bool_and(NOT ok) AS failing
    FROM ranked WHERE rank<=3 GROUP BY workspace_id,connector
  ), bindings AS (
    SELECT workspace_id,model AS connector,enabled FROM public.p5_model_credentials
    UNION ALL SELECT workspace_id,'context7',enabled FROM public.p3_context7 WHERE credential IS NOT NULL
    UNION ALL SELECT workspace_id,'feishu',enabled FROM public.p5_feishu_credentials
    UNION ALL SELECT workspace_id,'telegram',enabled FROM public.p5_telegram_credentials
  ), connectors AS (
    SELECT workspace_id AS "workspaceId",connector,b.enabled,o.last_attempt_at AS "lastAttemptAt",
      coalesce(o.observations,0) AS observations,coalesce(b.enabled,true) AND coalesce(o.failing,false) AS failing
    FROM bindings b FULL JOIN observations o USING(workspace_id,connector)
  ), recent_terminal AS (
    SELECT count(*) FILTER (WHERE status='failed') AS failures,count(*) FILTER (WHERE error='timeout') AS timeouts
    FROM workbench_ops.runs WHERE status='failed' AND coalesce(finished_at,created_at)>=now()-interval '24 hours'
  )
  SELECT jsonb_build_object(
    'workers',(SELECT coalesce(jsonb_agg(to_jsonb(w) ORDER BY w.seen_at DESC),'[]') FROM
      (SELECT id,seen_at,stopped,NOT stopped AND seen_at>=now()-interval '60 seconds' AS online
       FROM workbench_ops.workers ORDER BY seen_at DESC LIMIT 30) w),
    'onlineWorkers',(SELECT count(*) FROM workbench_ops.workers WHERE NOT stopped AND seen_at>=now()-interval '60 seconds'),
    'staleWorkers',(SELECT coalesce(jsonb_agg(id),'[]') FROM workbench_ops.workers WHERE NOT stopped
      AND seen_at<now()-interval '60 seconds' AND seen_at>=now()-interval '24 hours'),
    'oldestQueue',(SELECT to_jsonb(q) FROM (SELECT id,workspace_id AS "workspaceId",kind,waiting_since AS "waitingSince",
      greatest(0,extract(epoch FROM (now()-waiting_since))::int) AS seconds FROM queue) q),
    'failures',t.failures,'timeouts',t.timeouts,
    'sandboxActive',(SELECT count(*) FROM public.p5_chat_sandbox_slots WHERE active),
    'sandboxOrphans',(SELECT count(*) FROM public.p5_chat_sandbox_slots s JOIN public.p1_runs c ON c.id=s.run_id
      WHERE c.status IN ('completed','failed','cancelled')),
    'connectors',(SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.failing DESC,c."lastAttemptAt" DESC NULLS LAST,c."workspaceId",c.connector),'[]') FROM connectors c),
    'backup',(SELECT report||jsonb_build_object('recordedAt',recorded_at) FROM workbench_ops.evidence WHERE kind='backup' ORDER BY recorded_at DESC LIMIT 1),
    'restore',(SELECT report||jsonb_build_object('recordedAt',recorded_at) FROM workbench_ops.evidence WHERE kind='restore' ORDER BY recorded_at DESC LIMIT 1))
  FROM recent_terminal t;
$$;
