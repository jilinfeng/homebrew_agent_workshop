ALTER TABLE p3_skills
  ADD COLUMN hub_slug text,
  ADD COLUMN uninstalled boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT uninstalled OR (NOT enabled AND hub_slug IS NOT NULL)),
  ADD UNIQUE (workspace_id, hub_slug);
ALTER TABLE p3_skill_versions ADD COLUMN hub_digest text;
GRANT UPDATE (uninstalled) ON p3_skills TO workbench_web;
