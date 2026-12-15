ALTER TABLE workbench_usage.ledger ADD COLUMN context_trace jsonb;

-- Only Worker may attach counters to its own settled operation. No free text.
CREATE FUNCTION workbench_scope.record_context(ticket uuid, data jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF jsonb_typeof(data) <> 'object' OR pg_column_size(data)>8192 OR EXISTS (
    SELECT FROM jsonb_each(data - 'notes') AS e(k,v) WHERE NOT (
      (k IN ('messages','tools','images','systemTokens','memoryTokens','historyTokens','historyMessages',
        'userTokens','definitionTokens','resultTokens','assistantTokens','window','outputLimit','input','output','cached',
        'eligible','visible','ranked','selected','included','libraries','candidates','evidence','evidenceBytes',
        'overBudget','stale','expansions','elapsed','removedTools','beforeTokens','summaryBytes','discardedMessages','afterTokens','reducedUsers','reducedAnswers','reducedTools')
        AND jsonb_typeof(v)='number' AND v::text ~ '^[0-9]{1,12}$')
      OR (k='outline' AND v::text ~ '^"[SUATX]{0,128}"$')
      OR (k IN ('memory','history','failure','compression','compressionState','stage') AND v::text IN
        ('"excluded"','"unapproved"','"disabled"','"temporary"','"strict"','"timeout"','"failed"','"override"','"enabled"','"recovery"',
         '"knowledge"','"permission"','"continued"','"fresh"','"resumed"','"rate"','"authorization"','"network"',
         '"aborted"','"overflow"','"threshold"','"manual"','"completed"','"started"','"prepared"','"sent"','"tool"'))
    )
  ) THEN RAISE invalid_parameter_value; END IF;
  IF data ? 'notes' AND (jsonb_array_length(data->'notes') > 20 OR EXISTS (
    SELECT FROM jsonb_array_elements(data->'notes') n
    WHERE n::text !~ '^\["[a-f0-9]{8}", "(included|budget|limit|override|irrelevant|filtered)"\]$'
  )) THEN RAISE invalid_parameter_value; END IF;
  IF data ? 'compressionState' AND NOT data ? 'stage' THEN
    IF data - ARRAY['compression','compressionState','beforeTokens','summaryBytes','discardedMessages','afterTokens','reducedUsers','reducedAnswers','reducedTools'] <> '{}'::jsonb
      THEN RAISE invalid_parameter_value; END IF;
    UPDATE workbench_usage.ledger SET context_trace=context_trace || data
      WHERE id=ticket AND workspace_id=workbench_scope.workspace() AND metric='model'
        AND context_trace IS NOT NULL AND NOT context_trace ? 'compressionState';
    RETURN;
  END IF;
  UPDATE workbench_usage.ledger SET context_trace=data
    WHERE id=ticket AND workspace_id=workbench_scope.workspace() AND run_type IN ('chat','automation')
      AND state IN ('settled','released') AND context_trace IS NULL;
END $$;
REVOKE ALL ON FUNCTION workbench_scope.record_context(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.record_context(uuid,jsonb) TO workbench_worker;

CREATE FUNCTION workbench_admin.run_context(session_token text, workspace uuid, run_kind text, target uuid)
RETURNS SETOF jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  RETURN QUERY
  SELECT jsonb_build_object('at',l.created_at,'metric',l.metric,'model',l.model,
    'tool',CASE WHEN l.tool ~ '^[a-zA-Z0-9_:-]{1,128}$' THEN l.tool END,
    'sources',CASE WHEN row_number() OVER (ORDER BY l.created_at,l.id)=1 AND p.kb_state IS NOT NULL THEN
      jsonb_build_object(
        'documents',ARRAY(SELECT left(d,8) FROM jsonb_array_elements_text(p.kb_state->'choices') d
          WHERE d ~ '^[a-f0-9-]{36}$' LIMIT 20),
        'blocks',ARRAY(SELECT jsonb_build_object('id',b->>'id','doc',left(b->>'document_id',8),
          'cited',b->'cited'='true'::jsonb) FROM jsonb_array_elements(p.kb_refs) b
          WHERE b->>'id' ~ '^K[0-9]{1,2}$' AND b->>'document_id' ~ '^[a-f0-9-]{36}$' LIMIT 16)) END,
    'state',l.state,'charged',l.charged_tokens,'quality',l.quality,'trace',l.context_trace,
    'outcome',CASE WHEN l.outcome IN ('completed','failed','unknown') THEN l.outcome END)
  FROM workbench_usage.ledger l JOIN workbench_ops.runs r
    ON r.workspace_id=l.workspace_id AND r.kind=l.run_type AND r.id=l.run_id
  LEFT JOIN public.p1_runs p ON p.workspace_id=r.workspace_id AND p.id=r.execution_id
  WHERE l.workspace_id=workspace AND l.run_type=run_kind AND l.run_id=target
  ORDER BY l.created_at,l.id;
END $$;
REVOKE ALL ON FUNCTION workbench_admin.run_context(text,uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.run_context(text,uuid,text,uuid) TO workbench_web;
