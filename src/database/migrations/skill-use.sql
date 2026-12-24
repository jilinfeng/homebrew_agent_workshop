ALTER TABLE p3_skill_versions
  ADD COLUMN auto_match boolean NOT NULL DEFAULT true,
  ADD COLUMN text_summary boolean NOT NULL DEFAULT false;
UPDATE p3_skill_versions SET auto_match=false WHERE manual_only OR hub_digest IS NOT NULL;
ALTER TABLE p3_skill_versions ADD CHECK (NOT manual_only OR NOT auto_match);
GRANT UPDATE (keywords, auto_match, text_summary) ON p3_skill_versions TO workbench_web;
