-- Resume from the first current revision that has not been examined for this request.
ALTER TABLE kb_jobs ADD COLUMN inspection uuid, ADD COLUMN phrase text CHECK(length(phrase) BETWEEN 1 AND 160),
  ADD COLUMN inspected_at timestamptz;
ALTER TABLE kb_documents ADD COLUMN checked uuid, ADD COLUMN first_match integer,
  ADD COLUMN matches int;
GRANT UPDATE(inspection,phrase,inspected_at) ON kb_jobs TO workbench_web;
GRANT UPDATE(checked,first_match,matches) ON kb_documents TO workbench_worker;
