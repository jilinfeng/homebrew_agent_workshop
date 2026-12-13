CREATE TABLE kb_wiki (
  workspace_id uuid NOT NULL, collection_id uuid PRIMARY KEY, enabled boolean NOT NULL,
  model text NOT NULL CHECK(model IN ('glm','deepseek','qwen')), endpoint text NOT NULL,
  consent uuid NOT NULL DEFAULT gen_random_uuid(), zone text NOT NULL, assist boolean NOT NULL,
  due timestamptz NOT NULL DEFAULT now(), lease uuid, expires timestamptz,
  initial boolean NOT NULL DEFAULT true, last_success timestamptz, error text,
  pending int NOT NULL DEFAULT 0, oldest timestamptz, attempts int NOT NULL DEFAULT 0,
  active_key text, last_audit timestamptz, audit jsonb,
  FOREIGN KEY(workspace_id,collection_id) REFERENCES kb_collections(workspace_id,id) ON DELETE CASCADE
);
CREATE TABLE kb_pages (
  workspace_id uuid NOT NULL, collection_id uuid NOT NULL, topic text NOT NULL,
  version uuid NOT NULL DEFAULT gen_random_uuid(), fingerprint text NOT NULL,
  docs jsonb NOT NULL, content jsonb NOT NULL, model text NOT NULL, template int NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), bytes int NOT NULL,
  PRIMARY KEY(workspace_id,collection_id,topic),
  FOREIGN KEY(workspace_id,collection_id) REFERENCES kb_collections(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX kb_dependencies ON kb_pages USING gin(docs jsonb_path_ops);
CREATE TABLE kb_annotations (
  workspace_id uuid NOT NULL, collection_id uuid NOT NULL, topic text NOT NULL,
  note text NOT NULL, blocked text[] NOT NULL, bytes int NOT NULL,
  PRIMARY KEY(workspace_id,collection_id,topic),
  FOREIGN KEY(workspace_id,collection_id) REFERENCES kb_collections(workspace_id,id) ON DELETE CASCADE
);
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['kb_wiki','kb_pages','kb_annotations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY kb_owner ON %I TO workbench_web USING
      (workspace_id=(SELECT workbench_scope.workspace()) AND workspace_id=(SELECT workbench_scope.user_workspace()))',relation);
    EXECUTE format('CREATE POLICY kb_worker ON %I TO workbench_worker USING
      (workspace_id=(SELECT workbench_scope.workspace()))',relation);
    EXECUTE format('GRANT SELECT ON %I TO workbench_web, workbench_worker',relation);
  END LOOP;
END $$;
GRANT INSERT ON kb_wiki TO workbench_web;
GRANT UPDATE(enabled,model,endpoint,zone,assist,consent,due,lease,expires,error,active_key,attempts) ON kb_wiki TO workbench_web;
GRANT INSERT,UPDATE ON kb_annotations TO workbench_web;
GRANT DELETE ON kb_pages TO workbench_web;
GRANT INSERT,DELETE,UPDATE ON kb_pages TO workbench_worker;
GRANT UPDATE ON kb_wiki TO workbench_worker;

CREATE FUNCTION workbench_scope.forget_page() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM public.kb_pages WHERE workspace_id=OLD.workspace_id AND collection_id=OLD.collection_id
   AND docs @> jsonb_build_array(jsonb_build_object('revision_id',OLD.revision_id));
 RETURN OLD;
END $$;
CREATE TRIGGER kb_forget BEFORE DELETE ON kb_documents FOR EACH ROW EXECUTE FUNCTION workbench_scope.forget_page();

CREATE FUNCTION workbench_scope.next_wiki() RETURNS SETOF kb_wiki
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH picked AS (
   SELECT w.collection_id FROM public.kb_wiki w JOIN public.kb_collections c ON c.id=w.collection_id
    JOIN public.kb_jobs j ON j.collection_id=c.id
   WHERE w.enabled AND c.enabled AND j.requested=j.completed AND j.lease IS NULL AND j.error IS NULL
     AND w.due<=now() AND (w.lease IS NULL OR w.expires<now()) AND w.error IS DISTINCT FROM 'unknown'
   ORDER BY w.due,w.collection_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED
 )
 UPDATE public.kb_wiki w SET lease=gen_random_uuid(),expires=now()+interval '2 minutes'
 FROM picked p WHERE p.collection_id=w.collection_id RETURNING w.*
$$;

ALTER TABLE workbench_usage.ledger DROP CONSTRAINT ledger_run_type_check,
 ADD CONSTRAINT ledger_run_type_check CHECK(run_type IN ('chat','automation','evaluation','memory','wiki')),
 ADD COLUMN wiki_id uuid, ADD COLUMN wiki_initial boolean;
CREATE INDEX wiki_charges ON workbench_usage.ledger(wiki_id,created_at) WHERE run_type='wiki';

CREATE FUNCTION workbench_scope.wiki_month(library uuid) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT coalesce(sum(charged_tokens),0)::bigint FROM workbench_usage.ledger
  WHERE workspace_id=workbench_scope.workspace() AND workspace_id=workbench_scope.user_workspace()
    AND wiki_id=library AND run_type='wiki' AND cycle=workbench_usage.cycle(now())
$$;
CREATE FUNCTION workbench_scope.wiki_admit(library uuid,token uuid,ticket uuid,job text,cost int)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w uuid:=workbench_scope.workspace(); cfg public.kb_wiki; lim jsonb; counts record;
 month_start date:=workbench_usage.cycle(now());
BEGIN
 SELECT * INTO cfg FROM public.kb_wiki WHERE workspace_id=w AND collection_id=library
   AND enabled AND lease=token AND expires>now() AND active_key IS NULL FOR UPDATE;
 IF NOT FOUND OR cost NOT BETWEEN 1 AND 10000 THEN RETURN 'disabled'; END IF;
 IF EXISTS(SELECT FROM public.p1_runs WHERE status IN ('queued','running') AND (approval IS NULL OR approval_decision IS NOT NULL))
   OR EXISTS(SELECT FROM public.p2_runs WHERE status IN ('queued','running')) THEN RETURN 'busy'; END IF;
 PERFORM workbench_usage.lock_scope(w);
 SELECT coalesce(sum(charged_tokens) FILTER (WHERE wiki_initial),0) AS first,
   coalesce(sum(charged_tokens) FILTER (WHERE NOT wiki_initial AND created_at>now()-interval '24 hours'),0) AS daily,
   coalesce(sum(charged_tokens) FILTER (WHERE cycle=month_start),0) AS monthly
   INTO counts FROM workbench_usage.ledger WHERE run_type='wiki' AND wiki_id=library AND workspace_id=w;
 IF (cfg.initial AND counts.first+cost>100000) OR (NOT cfg.initial AND counts.daily+cost>20000)
    OR counts.monthly+cost>300000 THEN RETURN 'budget'; END IF;
 lim:=workbench_usage.effective(w);
 SELECT count(*) AS calls,coalesce(sum(CASE WHEN state IN ('reserved','started') THEN reserved_tokens ELSE charged_tokens END),0)
   AS tokens INTO counts FROM workbench_usage.ledger WHERE workspace_id=w AND cycle=month_start AND metric='model'
   AND state IN ('reserved','started','settled');
 IF counts.calls+1>(lim->>'monthModelCalls')::bigint OR counts.tokens+cost>(lim->>'monthTokens')::bigint
    OR (lim->>'runTokens')::bigint<cost OR (lim->>'runModelCalls')::bigint<1 THEN RETURN 'budget'; END IF;
 -- Persist a conservative charge before dispatch. Never automatically retry an ambiguous request.
 INSERT INTO workbench_usage.ledger(id,workspace_id,run_type,run_id,operation_id,cycle,metric,model,
   wiki_id,wiki_initial,state,reserved_tokens,charged_tokens,quality,outcome,settled_at)
   VALUES(ticket,w,'wiki',ticket,ticket,month_start,'model',cfg.model,library,cfg.initial,
     'settled',cost,cost,'unknown','unknown',now());
 UPDATE public.kb_wiki SET active_key=job WHERE collection_id=library;
 RETURN 'ok';
END $$;
CREATE FUNCTION workbench_scope.wiki_settle(ticket uuid,tokens bigint,result text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 UPDATE workbench_usage.ledger SET observed_tokens=tokens,charged_tokens=coalesce(tokens,reserved_tokens),
   quality=CASE WHEN tokens IS NULL THEN 'unknown' ELSE 'reported' END,
   outcome=result,settled_at=clock_timestamp() WHERE id=ticket AND workspace_id=workbench_scope.workspace()
    AND run_type='wiki' AND outcome='unknown' AND result IN ('completed','failed','unknown')
$$;
REVOKE ALL ON FUNCTION workbench_scope.next_wiki(), workbench_scope.wiki_admit(uuid,uuid,uuid,text,int),
 workbench_scope.wiki_settle(uuid,bigint,text),workbench_scope.wiki_month(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.next_wiki(),workbench_scope.wiki_admit(uuid,uuid,uuid,text,int),
 workbench_scope.wiki_settle(uuid,bigint,text) TO workbench_worker;
GRANT EXECUTE ON FUNCTION workbench_scope.wiki_month(uuid) TO workbench_web;
