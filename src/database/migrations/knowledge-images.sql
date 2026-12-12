CREATE TABLE kb_images (
  workspace_id uuid NOT NULL, collection_id uuid NOT NULL, document_id uuid NOT NULL,
  revision_id uuid NOT NULL, page integer NOT NULL CHECK(page BETWEEN 1 AND 200),
  jpeg bytea NOT NULL,
  PRIMARY KEY(workspace_id,collection_id,document_id,revision_id,page),
  FOREIGN KEY(workspace_id,collection_id,document_id,revision_id)
    REFERENCES kb_documents(workspace_id,collection_id,id,revision_id) ON DELETE CASCADE
);
ALTER TABLE kb_images ENABLE ROW LEVEL SECURITY;
CREATE POLICY kb_owner ON kb_images TO workbench_web USING
  (workspace_id=(SELECT workbench_scope.workspace()) AND workspace_id=(SELECT workbench_scope.user_workspace()));
CREATE POLICY kb_worker ON kb_images TO workbench_worker USING (workspace_id=(SELECT workbench_scope.workspace()));
GRANT SELECT ON kb_images TO workbench_web;
GRANT INSERT ON kb_images TO workbench_worker;
