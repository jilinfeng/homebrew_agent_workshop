CREATE OR REPLACE FUNCTION workbench_admin.evaluation_page(session_token text, tab text, ver text, term text, page_no integer, per_page integer, pinned uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM workbench_admin.require_operator(session_token);
  IF per_page IS NULL OR per_page NOT BETWEEN 1 AND 30 OR page_no IS NULL OR page_no < 1 THEN
    RAISE EXCEPTION 'Invalid page';
  END IF;
  RETURN (
    WITH history AS (
      SELECT id,recorded_at,report,
        CASE WHEN report->>'suite'='memory-12-v1' THEN 'memory'
             WHEN report->>'suite'='w7-vue-40-v1' THEN 'knowledge'
             WHEN report->>'suite'='w8-pilot-v1' THEN 'agent'
             WHEN NOT report ? 'suite' AND report->>'version'='a4-fixed-v1' THEN 'fixed'
             ELSE 'unknown' END AS category
      FROM workbench_ops.evidence WHERE kind='evaluation'
    ), matches AS (
      SELECT * FROM history WHERE (ver='' OR report->>'version'=ver)
        AND (term='' OR strpos(lower(concat_ws(' ',report->>'version',report->>'revision',
          report->>'model',report->>'mode',report->>'route',report->>'suite',id,
          '批次 '||(report->>'batch'),CASE report->>'mode' WHEN 'production' THEN '生产'
          WHEN 'local' THEN '本地' WHEN 'mock' THEN '模拟回执' END)),lower(term))>0)
    ), counts AS (
      SELECT category,count(*) AS n FROM matches GROUP BY category
    ), selected AS (
      SELECT coalesce(nullif(tab,'auto'),(SELECT category FROM counts WHERE category<>'unknown'
        ORDER BY array_position(ARRAY['memory','knowledge','agent','fixed'],category) LIMIT 1),'memory') AS active
    ), summary AS (
      SELECT active, (SELECT count(*) FROM matches WHERE active='' OR category=active) AS total FROM selected
    ), bounds AS (
      SELECT *,least(page_no,greatest(1,(total+per_page-1)/per_page)) AS page FROM summary
    ), results AS (
      SELECT id, recorded_at, report FROM matches,bounds WHERE active='' OR category=active
        ORDER BY recorded_at DESC,id DESC LIMIT per_page OFFSET (SELECT (page-1)*per_page FROM bounds)
    )
    SELECT jsonb_build_object('suite',active,'total',total,'page',page,'pageSize',per_page,
      'counts',coalesce((SELECT jsonb_object_agg(category,n) FROM counts),'{}'),
      'versions',coalesce((SELECT jsonb_agg(DISTINCT report->>'version') FROM history),'[]'),
      'baseline',(SELECT report||jsonb_build_object('id',id,'recordedAt',recorded_at)
        FROM history WHERE id=pinned AND category=active),
      'items',coalesce((SELECT jsonb_agg(report||jsonb_build_object('id',id,'recordedAt',recorded_at)
        ORDER BY recorded_at DESC,id DESC) FROM results),'[]')) FROM bounds
  );
END $$;
REVOKE EXECUTE ON FUNCTION workbench_admin.evaluation_page(text,text,text,text,integer,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.evaluation_page(text,text,text,text,integer,integer,uuid) TO workbench_web;

CREATE OR REPLACE FUNCTION workbench_scope.publish_evaluation(target uuid,owner_key uuid,payload jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  task workbench_ops.evaluation_jobs%ROWTYPE;
  result uuid;
  next_batch integer;
  current_item text;
  row_data jsonb;
  charged bigint;
  calls integer;
  actual_in bigint;
  actual_out bigint;
BEGIN
  SELECT * INTO task FROM workbench_ops.evaluation_jobs WHERE id=target AND lease=owner_key FOR UPDATE;
  IF NOT FOUND OR task.plan->>'mode'<>'live' THEN RETURN NULL; END IF;
  IF task.report_id IS NOT NULL THEN RETURN task.report_id; END IF;
  IF task.status<>'review' OR payload IS NULL OR octet_length(payload::text)>65536
     OR payload->>'mode' IS DISTINCT FROM 'local'
     OR NOT payload @> (task.plan - ARRAY['mode','confirmed','items','budget','baseline'])
     OR EXISTS (SELECT FROM workbench_ops.evaluation_requests WHERE job=target AND actual_input IS NULL)
     OR (SELECT count(*) FROM jsonb_array_elements(payload->'cases') c WHERE c->>'status'<>'pending')<>cardinality(task.finished)
    THEN RETURN NULL; END IF;
  FOREACH current_item IN ARRAY task.finished LOOP
    SELECT c INTO row_data FROM jsonb_array_elements(payload->'cases') c
      WHERE concat_ws('-',c->>'id',c->>'arm')=current_item AND c->>'status'<>'pending';
    SELECT count(*),sum(actual_input::bigint+actual_output),sum(actual_input),sum(actual_output) INTO calls,charged,actual_in,actual_out
      FROM workbench_ops.evaluation_requests WHERE job=target AND evaluation_requests.item=current_item;
    IF calls=0 OR charged IS DISTINCT FROM (row_data->>'tokens')::bigint
       OR (row_data ? 'arm' AND calls IS DISTINCT FROM (row_data->>'calls')::integer)
       OR (task.plan->>'suite'='w8-pilot-v1' AND (
         calls IS DISTINCT FROM (row_data->>'calls')::integer
         OR actual_in IS DISTINCT FROM (row_data->>'input')::bigint
         OR actual_out IS DISTINCT FROM (row_data->>'output')::bigint
         OR row_data ? 'arm'))
      THEN RAISE EXCEPTION 'Evaluation receipt mismatch'; END IF;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtext('workbench.live.archive'));
  SELECT coalesce(max((report->>'batch')::integer),0)+1 INTO next_batch FROM workbench_ops.evidence
    WHERE kind='evaluation' AND report->>'suite'=payload->>'suite' AND report->>'version'=payload->>'version' AND report->>'mode'='local';
  INSERT INTO workbench_ops.evidence(kind,report) VALUES ('evaluation',payload||jsonb_build_object('batch',next_batch)) RETURNING id INTO result;
  UPDATE workbench_ops.evaluation_jobs SET status='completed',report_id=result WHERE id=target;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION workbench_scope.publish_evaluation(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.publish_evaluation(uuid,uuid,jsonb) TO workbench_worker;
