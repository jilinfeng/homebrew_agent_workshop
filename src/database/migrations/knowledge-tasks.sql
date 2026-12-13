ALTER TABLE p2_tasks ADD COLUMN kb_scope jsonb;
ALTER TABLE p2_runs ADD COLUMN kb_scope jsonb;
GRANT INSERT(kb_scope),UPDATE(kb_scope) ON p2_tasks TO workbench_web;
GRANT INSERT(kb_scope) ON p2_runs TO workbench_web,workbench_worker;
