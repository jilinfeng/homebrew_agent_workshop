-- Initial simulation schema. The live migration also upgrades existing rehearsal databases.
CREATE TABLE workbench_ops.evaluation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor text NOT NULL,
  request_key text NOT NULL,
  plan jsonb NOT NULL CHECK (plan->>'mode' = 'simulation'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','stopping','stopped','completed','blocked','unknown')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  heartbeat timestamptz,
  lease uuid,
  stopped_by text,
  finished text[] NOT NULL DEFAULT '{}',
  UNIQUE(actor,request_key)
);
CREATE INDEX evaluation_queue ON workbench_ops.evaluation_jobs(status,created_at,id);
CREATE TABLE workbench_ops.evaluation_requests (
  job uuid NOT NULL REFERENCES workbench_ops.evaluation_jobs,
  slot text NOT NULL,
  item text NOT NULL,
  reserved_input integer NOT NULL CHECK (reserved_input > 0),
  reserved_output integer NOT NULL CHECK (reserved_output > 0),
  actual_input integer CHECK (actual_input >= 0),
  actual_output integer CHECK (actual_output >= 0),
  CHECK ((actual_input IS NULL) = (actual_output IS NULL)),
  PRIMARY KEY(job,slot)
);

-- Count unconfirmed requests at their full reservation, including after a restart.
CREATE VIEW workbench_ops.evaluation_usage AS
 SELECT job, count(*) AS requests,
   coalesce(sum(actual_input),0) AS input, coalesce(sum(actual_output),0) AS output,
   count(*) FILTER (WHERE actual_input IS NULL) AS pending,
   coalesce(sum(reserved_input) FILTER (WHERE actual_input IS NULL),0) AS held_input,
   coalesce(sum(reserved_output) FILTER (WHERE actual_output IS NULL),0) AS held_output
 FROM workbench_ops.evaluation_requests GROUP BY job;
