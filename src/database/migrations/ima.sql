CREATE TABLE kb_ima (
  workspace_id uuid PRIMARY KEY REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  revision uuid NOT NULL,
  ciphertext text NOT NULL,
  bindings jsonb NOT NULL DEFAULT '[]'
);
ALTER TABLE kb_ima ENABLE ROW LEVEL SECURITY;
CREATE POLICY ima_owner ON kb_ima TO workbench_web USING
 (workspace_id=(SELECT workbench_scope.workspace()) AND workspace_id=(SELECT workbench_scope.user_workspace()));
CREATE POLICY ima_worker ON kb_ima FOR SELECT TO workbench_worker USING
 (workspace_id=(SELECT workbench_scope.workspace()));
GRANT SELECT,INSERT,UPDATE,DELETE ON kb_ima TO workbench_web;
GRANT SELECT ON kb_ima TO workbench_worker;

-- Global W7_EXTERNAL remains off by default. Administrators can further restrict each workspace.
INSERT INTO workbench_config.revisions(document)
SELECT jsonb_set(current.document, '{capabilities,ima}', 'true'::jsonb)
FROM workbench_config.head(NULL) current
WHERE NOT (current.document->'capabilities' ? 'ima');
