-- Chat history can check queue membership only within the current workspace.
CREATE POLICY scoped_pending_status ON memory_pending FOR SELECT TO workbench_web
  USING (workspace_id = workbench_scope.workspace());
GRANT SELECT(run_id) ON memory_pending TO workbench_web;
