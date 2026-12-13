ALTER TABLE kb_collections ADD COLUMN endpoints jsonb NOT NULL DEFAULT '{}';
GRANT UPDATE(endpoints) ON kb_collections TO workbench_web;
ALTER TABLE p1_runs ADD COLUMN kb_scope jsonb, ADD COLUMN kb_state jsonb, ADD COLUMN kb_refs jsonb;
GRANT INSERT(kb_scope) ON p1_runs TO workbench_web,workbench_worker;
GRANT UPDATE(kb_state,kb_refs) ON p1_runs TO workbench_worker;
