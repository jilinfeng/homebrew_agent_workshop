-- Only Worker may attach counters to its own settled operation. No free text.
CREATE OR REPLACE FUNCTION workbench_scope.record_context(ticket uuid, data jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF jsonb_typeof(data) <> 'object' OR pg_column_size(data)>8192 OR EXISTS (
    SELECT FROM jsonb_each(data - 'notes') AS e(k,v) WHERE NOT (
      (k IN ('messages','tools','images','systemTokens','memoryTokens','historyTokens','historyMessages',
        'userTokens','definitionTokens','resultTokens','kbResultTokens','memoryResultTokens','assistantTokens','window','outputLimit','input','output','cached',
        'budgetTruncated','eligible','visible','ranked','selected','included','libraries','candidates','evidence','evidenceBytes',
        'overBudget','stale','expansions','elapsed','removedTools','compressionMs','beforeTokens','summaryBytes','discardedMessages','afterTokens','reducedUsers','reducedAnswers','reducedTools')
        AND jsonb_typeof(v)='number' AND v::text ~ '^[0-9]{1,12}$')
      OR (k='repeatRead' AND v='1'::jsonb AND (data->>'stage') IS NOT DISTINCT FROM 'tool')
      OR (k='compressionIncomplete' AND v='true'::jsonb)
      OR (k='followup' AND v::text IN ('"none"','"applied"','"ambiguous"','"topic_shift"','"no_signal"','"missing_agreement"'))
      OR (k='memory' AND v::text='"partial_override"')
      OR (k='phase' AND v::text IN ('"dialog"','"summary"'))
      OR (k='compressionAt' AND v::text IN ('"before"','"after"'))
      OR (k='outline' AND v::text ~ '^"[SUATX]{0,128}"$')
      OR (k IN ('memory','history','failure','compression','compressionState','stage') AND v::text IN
        ('"excluded"','"unapproved"','"disabled"','"temporary"','"strict"','"timeout"','"failed"','"override"','"enabled"','"recovery"',
         '"knowledge"','"permission"','"continued"','"fresh"','"resumed"','"rate"','"authorization"','"network"',
         '"aborted"','"overflow"','"threshold"','"manual"','"completed"','"started"','"prepared"','"sent"','"tool"'))
    )
  ) THEN RAISE invalid_parameter_value; END IF;
  IF data ?| ARRAY['kbResultTokens','memoryResultTokens'] AND
     (NOT data ?& ARRAY['resultTokens','kbResultTokens','memoryResultTokens'] OR
      (data->>'kbResultTokens')::bigint + (data->>'memoryResultTokens')::bigint > (data->>'resultTokens')::bigint)
  THEN RAISE invalid_parameter_value; END IF;
  IF data ? 'notes' AND (jsonb_array_length(data->'notes') > 20 OR EXISTS (
    SELECT FROM jsonb_array_elements(data->'notes') n
    WHERE n::text !~ '^\["[a-f0-9]{8}", "(included|budget|limit|override|irrelevant|filtered|permission|ambiguous|omitted|impersonal)"\]$'
  )) THEN RAISE invalid_parameter_value; END IF;
  IF (data ? 'compressionState' OR data = '{"compressionIncomplete":true}'::jsonb) AND NOT data ? 'stage' THEN
    IF data - ARRAY['compressionIncomplete','compression','compressionState','compressionAt','compressionMs','beforeTokens','summaryBytes','discardedMessages','afterTokens','reducedUsers','reducedAnswers','reducedTools'] <> '{}'::jsonb
      THEN RAISE invalid_parameter_value; END IF;
    UPDATE workbench_usage.ledger SET context_trace=context_trace || data
      WHERE id=ticket AND workspace_id=workbench_scope.workspace() AND metric='model'
        AND context_trace IS NOT NULL AND NOT context_trace ? 'compressionIncomplete'
        AND ((data ? 'compressionState') <> (context_trace ? 'compressionState'))
        AND run_type IN ('chat','automation') AND state IN ('settled','released')
        AND pg_column_size(context_trace || data) <= 8192;
    RETURN;
  END IF;
  UPDATE workbench_usage.ledger SET context_trace=data
    WHERE id=ticket AND workspace_id=workbench_scope.workspace() AND run_type IN ('chat','automation')
      AND state IN ('settled','released') AND context_trace IS NULL;
END $$;
REVOKE ALL ON FUNCTION workbench_scope.record_context(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.record_context(uuid,jsonb) TO workbench_worker;
