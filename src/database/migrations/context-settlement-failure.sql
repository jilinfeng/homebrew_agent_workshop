-- A lost reply may mean the original settlement already committed. Apply the
-- same conservative accounting as recover_usage, but only to this operation.
CREATE FUNCTION workbench_scope.recover_usage_ticket(ticket uuid, execution_type text, target uuid,
  injected integer, guidance integer, definitions integer, results integer, followup boolean, estimate integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ws uuid := workbench_scope.workspace(); run record;
BEGIN
  IF ws IS NULL THEN RETURN; END IF;
  PERFORM workbench_usage.lock_scope(ws);
  SELECT * INTO run FROM workbench_usage.execution(execution_type,target);
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE workbench_usage.ledger l SET
    state=CASE WHEN l.state='reserved' THEN 'released' ELSE 'settled' END,
    charged_tokens=CASE WHEN l.state='started' THEN l.reserved_tokens ELSE 0 END,
    quality=CASE WHEN l.state='started' AND l.metric='model' THEN 'unknown' END,
    outcome=CASE WHEN l.state='reserved' THEN 'abandoned' ELSE 'unknown' END,
    settled_at=clock_timestamp(),
    memory_usage=CASE WHEN l.state='started' AND l.metric='model' AND injected IS NOT NULL
      AND l.memory_usage IS NULL THEN jsonb_build_object(
        'injectedBytes',injected,'guidanceBytes',guidance,'toolBytes',definitions,
        'resultBytes',results,'followup',followup,'estimatedTokens',estimate)
      ELSE l.memory_usage END
  WHERE l.id=ticket AND l.workspace_id=ws AND l.run_type=run.run_type AND l.run_id=run.run_id
    AND l.state IN ('reserved','started');
END $$;
REVOKE ALL ON FUNCTION workbench_scope.recover_usage_ticket(uuid,text,uuid,integer,integer,integer,integer,boolean,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.recover_usage_ticket(uuid,text,uuid,integer,integer,integer,integer,boolean,integer) TO workbench_worker;
