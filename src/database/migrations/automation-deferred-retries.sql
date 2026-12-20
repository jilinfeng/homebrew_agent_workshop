ALTER TABLE public.p2_runs
  ADD COLUMN deferred_failures integer NOT NULL DEFAULT 0 CHECK (deferred_failures >= 0),
  ADD COLUMN deferred_retry_at timestamptz;
GRANT UPDATE (deferred_failures, deferred_retry_at) ON public.p2_runs TO workbench_worker;

-- Apply the cutoff before LIMIT so a backlog of failed deliveries cannot hide
-- runnable tasks. Cancellation always bypasses both backoff and capacity checks.
CREATE OR REPLACE FUNCTION workbench_scope.deferred_automations() RETURNS TABLE(id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH active AS MATERIALIZED (
    SELECT workspace_id,count(*) AS used FROM workbench_resource.current_runs WHERE active GROUP BY workspace_id
  )
  SELECT r.id FROM public.p2_runs r LEFT JOIN active a USING(workspace_id)
  WHERE r.resource_deferred AND r.execution_id IS NULL AND r.status IN ('queued','running','publishing')
    AND (r.cancel_requested OR r.deferred_retry_at IS NULL OR r.deferred_retry_at <= statement_timestamp())
    AND (r.cancel_requested OR r.status IN ('running','publishing') OR
      (coalesce(a.used,0) < (workbench_resource.effective(r.workspace_id)->>'concurrency')::int
        AND (SELECT coalesce(sum(used),0) FROM active) < (workbench_resource.effective(NULL)->>'globalConcurrency')::int))
  ORDER BY r.created_at,r.id LIMIT 100
$$;
