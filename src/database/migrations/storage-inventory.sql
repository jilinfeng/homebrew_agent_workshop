-- Only operators can enumerate workspaces. Personal requests must match both
-- the authenticated account and the transaction's workspace.
CREATE FUNCTION workbench_admin.storage_inventory(session_token text, target uuid)
RETURNS TABLE(id uuid, email text, stats jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF session_token IS NULL THEN
    IF target IS NULL OR target IS DISTINCT FROM workbench_scope.user_workspace()
       OR target IS DISTINCT FROM workbench_scope.workspace() THEN
      RAISE EXCEPTION 'invalid workspace' USING ERRCODE='42501';
    END IF;
  ELSE
    PERFORM workbench_admin.require_operator(session_token);
  END IF;
  RETURN QUERY
  WITH sizes AS (
    SELECT d.workspace_id, 'indexed' AS kind, d.bytes AS n FROM public.kb_documents d
    UNION ALL SELECT p.workspace_id, 'indexed', p.bytes FROM public.kb_pages p
    UNION ALL SELECT a.workspace_id, 'indexed', a.bytes FROM public.kb_annotations a
    UNION ALL SELECT s.workspace_id, 'sessions', pg_column_size(s) FROM public.p1_sessions s
    UNION ALL SELECT r.workspace_id, 'runs', pg_column_size(r) FROM public.p1_runs r
    UNION ALL SELECT r.workspace_id, 'runs', pg_column_size(r) FROM public.p2_runs r
    UNION ALL SELECT e.workspace_id, 'events', pg_column_size(e) FROM public.p1_events e
    UNION ALL SELECT l.workspace_id, 'traces', pg_column_size(l.context_trace)
      FROM workbench_usage.ledger l WHERE l.context_trace IS NOT NULL
  ), totals AS (
    SELECT workspace_id,kind,sum(n) AS bytes FROM sizes
    WHERE target IS NULL OR workspace_id=target GROUP BY workspace_id,kind
  ), breakdown AS (
    SELECT workspace_id, jsonb_object_agg(kind,bytes) AS sizes FROM totals GROUP BY workspace_id
  )
  SELECT w.id, CASE WHEN session_token IS NOT NULL THEN u.email::text END,
    jsonb_build_object('limit',workbench_resource.effective(w.id)->'storageBytes') ||
    coalesce(b.sizes,'{}')
  FROM public.p1_workspaces w JOIN public."user" u ON u.id=w.user_id
  LEFT JOIN breakdown b ON b.workspace_id=w.id
  WHERE target IS NULL OR w.id=target;
END $$;
REVOKE ALL ON FUNCTION workbench_admin.storage_inventory(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.storage_inventory(text,uuid) TO workbench_web;
