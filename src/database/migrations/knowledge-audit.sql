-- Separate, model-free maintenance also runs when the previous generation failed.
CREATE FUNCTION workbench_scope.wiki_audit() RETURNS SETOF uuid
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH schedule AS (
   SELECT w.collection_id,w.workspace_id,
     date_trunc('week',localtime_now+interval '1 day'-interval '3 hours')-interval '1 day'+interval '3 hours' AS latest,
     w.last_audit AT TIME ZONE w.zone AS last_check
   FROM public.kb_wiki w JOIN public.kb_collections c ON c.id=w.collection_id
   CROSS JOIN LATERAL (SELECT now() AT TIME ZONE w.zone AS localtime_now) t
   WHERE w.enabled AND c.enabled
 ), selected AS (
   SELECT * FROM schedule WHERE last_check IS NULL OR last_check<latest ORDER BY last_check NULLS FIRST LIMIT 10
 )
 UPDATE public.kb_wiki w SET last_audit=now(),audit=jsonb_build_object(
   'issues',(SELECT count(*) FROM public.kb_documents d WHERE d.collection_id=w.collection_id AND d.state<>'ready'),
   'duplicates',(SELECT count(*)-count(DISTINCT lower(p.content->>'title')) FROM public.kb_pages p WHERE p.collection_id=w.collection_id),
   'broken',(SELECT count(*) FROM public.kb_pages p CROSS JOIN LATERAL jsonb_array_elements(p.docs) AS ref
     WHERE p.collection_id=w.collection_id AND NOT EXISTS(SELECT FROM public.kb_documents d WHERE d.collection_id=w.collection_id
       AND d.revision_id::text=ref->>'revision_id' AND d.id::text=ref->>'document_id')))
 FROM selected s WHERE s.collection_id=w.collection_id RETURNING w.collection_id
$$;
REVOKE ALL ON FUNCTION workbench_scope.wiki_audit() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_scope.wiki_audit() TO workbench_worker;
