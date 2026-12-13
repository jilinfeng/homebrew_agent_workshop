-- A v1 topic is a position, not evidence of which documents were annotated.
-- Retain historical notes for manual review without applying them to new pages.
ALTER TABLE kb_annotations DROP CONSTRAINT kb_annotations_pkey,
  ADD COLUMN annotation_id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  ADD COLUMN source_ids uuid[] CHECK (cardinality(source_ids) BETWEEN 1 AND 5),
  ADD UNIQUE(workspace_id,collection_id,source_ids);
GRANT DELETE ON kb_annotations TO workbench_web;
