CREATE INDEX evaluation_history ON workbench_ops.evidence(recorded_at DESC,id DESC)
  WHERE kind='evaluation';

CREATE FUNCTION workbench_admin.evaluation_page(session_token text, tab text, ver text, term text, page_no integer, per_page integer, pinned uuid)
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
        ORDER BY array_position(ARRAY['memory','knowledge','fixed'],category) LIMIT 1),'memory') AS active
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

-- Serialize the short archive step per suite. Retries return the same evidence ID.
CREATE TABLE workbench_ops.offline_requests (
  operator_id text NOT NULL,
  request_key text NOT NULL,
  evidence_id uuid NOT NULL UNIQUE REFERENCES workbench_ops.evidence(id),
  PRIMARY KEY(operator_id,request_key)
);
CREATE FUNCTION workbench_admin.archive_offline(session_token text, request_key text, payload jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  actor text;
  result uuid;
  suite_id text := payload->>'suite';
  next_batch integer;
BEGIN
  SELECT operator_id INTO actor FROM workbench_admin.require_operator(session_token);
  IF request_key IS NULL OR request_key !~ '^[0-9a-f]{32}$' OR
     (payload->>'mode') IS DISTINCT FROM 'mock' OR suite_id IS NULL OR
     suite_id NOT IN ('memory-12-v1','w7-vue-40-v1') OR length(payload::text)>65536 OR
     jsonb_array_length(payload->'cases') IS DISTINCT FROM
       (CASE WHEN suite_id='memory-12-v1' THEN 24 ELSE 40 END) THEN
    RAISE EXCEPTION 'Invalid offline report';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('workbench.offline.archive'));
  SELECT e.id INTO result FROM workbench_ops.offline_requests r JOIN workbench_ops.evidence e ON e.id=r.evidence_id
    WHERE r.operator_id=actor AND r.request_key=$2 AND e.report->>'suite'=suite_id;
  IF FOUND THEN RETURN result; END IF;
  SELECT coalesce(max((report->>'batch')::integer),0)+1 INTO next_batch FROM workbench_ops.evidence
    WHERE kind='evaluation' AND report->>'suite'=suite_id AND report->>'version'=payload->>'version' AND report->>'mode'='mock';
  INSERT INTO workbench_ops.evidence(kind,report) VALUES('evaluation',payload||jsonb_build_object('batch',next_batch))
    RETURNING id INTO result;
  INSERT INTO workbench_ops.offline_requests VALUES(actor,$2,result);
  RETURN result;
END $$;
REVOKE EXECUTE ON FUNCTION workbench_admin.archive_offline(text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_admin.archive_offline(text,text,jsonb) TO workbench_web;
