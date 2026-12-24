CREATE TABLE p3_remote_mcp (
  workspace_id uuid NOT NULL REFERENCES p1_workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  endpoint text NOT NULL,
  credential text,
  enabled boolean NOT NULL DEFAULT true,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  tools jsonb NOT NULL,
  PRIMARY KEY (workspace_id, name)
);
ALTER TABLE p3_remote_mcp ENABLE ROW LEVEL SECURITY;
CREATE POLICY private_workspace ON p3_remote_mcp TO workbench_web
  USING (workspace_id = (SELECT workbench_scope.workspace()) AND workspace_id = (SELECT workbench_scope.user_workspace()));
CREATE POLICY p5_worker_scope ON p3_remote_mcp TO workbench_worker
  USING (workspace_id = (SELECT workbench_scope.workspace()));
GRANT SELECT, INSERT, UPDATE, DELETE ON p3_remote_mcp TO workbench_web;
GRANT SELECT ON p3_remote_mcp TO workbench_worker;
