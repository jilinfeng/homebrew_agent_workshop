CREATE TABLE kb_collections (
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  directory text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  models text[] NOT NULL DEFAULT '{}',
  access_version integer NOT NULL DEFAULT 1,
  generation bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(workspace_id,id),
  FOREIGN KEY(project_id,workspace_id) REFERENCES p5_projects(id,workspace_id) ON DELETE CASCADE
);
CREATE TABLE kb_bindings (
  workspace_id uuid NOT NULL, collection_id uuid NOT NULL, project_id uuid NOT NULL,
  PRIMARY KEY(workspace_id,collection_id,project_id),
  FOREIGN KEY(workspace_id,collection_id) REFERENCES kb_collections(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(project_id,workspace_id) REFERENCES p5_projects(id,workspace_id) ON DELETE CASCADE
);
-- A collection has one durable scan cursor. A wake during an active lease is
-- retained by comparing the requested sequence at claim and at completion.
CREATE TABLE kb_jobs (
  workspace_id uuid NOT NULL, collection_id uuid NOT NULL,
  requested bigint NOT NULL DEFAULT 1, completed bigint NOT NULL DEFAULT 0,
  due timestamptz NOT NULL DEFAULT now(), lease uuid, expires timestamptz,
  checked_at timestamptz, total integer NOT NULL DEFAULT 0, processed integer NOT NULL DEFAULT 0,
  error text, attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY(workspace_id,collection_id),
  FOREIGN KEY(workspace_id,collection_id) REFERENCES kb_collections(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX kb_due ON kb_jobs(due);
CREATE TABLE kb_documents (
  workspace_id uuid NOT NULL, collection_id uuid NOT NULL, id uuid NOT NULL,
  path text NOT NULL, size bigint NOT NULL, title text NOT NULL,
  revision_id uuid NOT NULL, version jsonb, parser text NOT NULL,
  state text NOT NULL CHECK(state IN ('ready','skipped','failed','partial')),
  issue text, coverage jsonb NOT NULL DEFAULT '{}',
  bytes bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,collection_id,id),
  UNIQUE(workspace_id,collection_id,path),
  UNIQUE(workspace_id,collection_id,id,revision_id),
  FOREIGN KEY(workspace_id,collection_id) REFERENCES kb_collections(workspace_id,id) ON DELETE CASCADE
);
CREATE TABLE kb_blocks (
  workspace_id uuid NOT NULL, collection_id uuid NOT NULL,
  document_id uuid NOT NULL, revision_id uuid NOT NULL,
  ordinal integer NOT NULL, heading text NOT NULL, body text NOT NULL, locator jsonb NOT NULL,
  terms jsonb NOT NULL, length integer NOT NULL,
  PRIMARY KEY(workspace_id,collection_id,document_id,revision_id,ordinal),
  FOREIGN KEY(workspace_id,collection_id,document_id,revision_id)
    REFERENCES kb_documents(workspace_id,collection_id,id,revision_id) ON DELETE CASCADE
);
CREATE INDEX kb_postings ON kb_blocks USING gin(terms);
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['kb_collections','kb_bindings','kb_jobs','kb_documents','kb_blocks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY kb_owner ON %I TO workbench_web USING
      (workspace_id=(SELECT workbench_scope.workspace()) AND workspace_id=(SELECT workbench_scope.user_workspace()))',relation);
    EXECUTE format('CREATE POLICY kb_worker ON %I TO workbench_worker USING
      (workspace_id=(SELECT workbench_scope.workspace()))',relation);
    EXECUTE format('GRANT SELECT ON %I TO workbench_web, workbench_worker',relation);
  END LOOP;
END $$;
GRANT INSERT,DELETE ON kb_collections,kb_bindings TO workbench_web;
GRANT UPDATE(name,enabled,models,access_version) ON kb_collections TO workbench_web;
GRANT INSERT ON kb_jobs TO workbench_web;
GRANT UPDATE(requested,due,error) ON kb_jobs TO workbench_web;
GRANT UPDATE(generation) ON kb_collections TO workbench_worker;
GRANT UPDATE ON kb_jobs TO workbench_worker;
GRANT INSERT,DELETE ON kb_documents,kb_blocks TO workbench_worker;

CREATE FUNCTION workbench_scope.claim_kb() RETURNS TABLE(workspace_id uuid,collection_id uuid,lease uuid,requested bigint)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH pending AS (
    SELECT j.workspace_id,j.collection_id FROM public.kb_jobs j
      JOIN public.kb_collections c ON (c.workspace_id,c.id)=(j.workspace_id,j.collection_id)
    WHERE c.enabled AND j.due<=clock_timestamp() AND (j.lease IS NULL OR j.expires<clock_timestamp())
    ORDER BY j.due,j.collection_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE public.kb_jobs j SET lease=gen_random_uuid(),expires=clock_timestamp()+interval '90 seconds',
    processed=0,total=0,error=NULL FROM pending p
  WHERE (j.workspace_id,j.collection_id)=(p.workspace_id,p.collection_id)
  RETURNING j.workspace_id,j.collection_id,j.lease,j.requested
$$;
REVOKE ALL ON FUNCTION workbench_scope.claim_kb() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.claim_kb() TO workbench_worker;
