import { database, transaction } from "../database/client.js";
import { RequestError } from "../workbench/request.js";
import { collection, unavailable } from "./catalog.js";
import { readVersion } from "./query.js";

export async function inspectSources(workspace, id, phrase) {
  if (typeof phrase !== "string" || !phrase.trim() || phrase.length > 160 || phrase.includes("\0"))
    throw new RequestError("invalidKnowledge", 400);
  return transaction(database(), async (db) => {
    const c = await collection(workspace, id, db, true);
    if (!c.enabled) throw unavailable();
    await db.query(
      `UPDATE kb_jobs SET inspection=gen_random_uuid(),phrase=$2,inspected_at=NULL,
     due=now(),requested=requested+1,error=NULL WHERE collection_id=$1`,
      [id, phrase.trim()]
    );
    return { ok: true };
  });
}

// No ranking or model calls. Negative results apply only to a completely parsed revision.
export async function inspectBatch(job, signal) {
  const db = database();
  const {
    rows: [task],
  } = await db.query(
    `SELECT inspection,phrase FROM kb_jobs WHERE lease=$1
   AND requested=$2 AND inspection IS NOT NULL`,
    [job.lease, job.requested]
  );
  if (!task) return;
  while (!signal.aborted) {
    const result = await db.query(
      `WITH pending AS (
     SELECT d.workspace_id,d.collection_id,d.id,d.revision_id FROM kb_documents d
     JOIN kb_jobs j USING(workspace_id,collection_id)
     WHERE j.lease=$1 AND j.expires>now() AND j.requested=$2 AND j.inspection=$3
       AND d.checked IS DISTINCT FROM $3 AND d.state IN ('ready','partial') ORDER BY d.path LIMIT 10
   ), counts AS (
     SELECT p.id,p.revision_id,min(b.ordinal) AS first_match,count(DISTINCT coalesce(b.origin,b.ordinal)) AS matches
     FROM pending p LEFT JOIN kb_blocks b
       ON (b.workspace_id,b.collection_id,b.document_id,b.revision_id)=(p.workspace_id,p.collection_id,p.id,p.revision_id)
       AND strpos(lower(b.body),lower($4))>0
     GROUP BY p.id,p.revision_id
   ) UPDATE kb_documents d SET checked=$3,first_match=c.first_match,matches=c.matches
       FROM counts c WHERE d.id=c.id AND d.revision_id=c.revision_id AND d.collection_id=$5`,
      [job.lease, job.requested, task.inspection, task.phrase, job.collection_id]
    );
    if (!result.rowCount) break;
    const lease = await db.query(
      "UPDATE kb_jobs SET expires=now()+interval '90 seconds' WHERE lease=$1 AND expires>now()",
      [job.lease]
    );
    if (!lease.rowCount) throw unavailable();
  }
  if (signal.aborted) throw unavailable();
  await db.query(
    "UPDATE kb_jobs SET inspected_at=now() WHERE lease=$1 AND requested=$2 AND inspection=$3 AND expires>now()",
    [job.lease, job.requested, task.inspection]
  );
}

export async function inspection(workspace, id, offset = 0) {
  const c = await collection(workspace, id);
  if (!c.enabled || !Number.isSafeInteger(offset) || offset < 0) throw unavailable();
  const {
    rows: [job],
  } = await database().query(
    `SELECT inspection,phrase,inspected_at,error,
   requested<>completed OR lease IS NOT NULL AS pending FROM kb_jobs WHERE collection_id=$1`,
    [id]
  );
  if (!job?.inspection) return null;
  // Summaries describe the indexed snapshot. Only open sources for the
  // displayed page. A stale row cannot confer access even if counts lag.
  const { rows: [{ counts, docs: rows, total }] } = await database().query(
    `WITH snapshot AS (
       SELECT collection_id,id AS document_id,revision_id,path,state,issue,first_match AS ordinal,matches,
         CASE WHEN state NOT IN ('ready','partial') THEN state
              WHEN checked IS DISTINCT FROM $2 THEN 'unchecked'
              WHEN matches>0 THEN 'hit' WHEN state='partial' THEN 'partial' ELSE 'miss' END AS status
       FROM kb_documents WHERE collection_id=$1
     ), stats AS (SELECT status,count(*) AS n FROM snapshot GROUP BY status),
     page AS (SELECT * FROM snapshot ORDER BY path,document_id LIMIT 25 OFFSET $3)
     SELECT coalesce(jsonb_object_agg(status,n),'{}') AS counts,coalesce(sum(n),0)::int AS total,
       (SELECT coalesce(jsonb_agg(page ORDER BY path,document_id),'[]') FROM page) AS docs FROM stats`,
    [id,job.inspection,offset]
  );
  for (const doc of rows) {
    if (["hit", "miss", "partial"].includes(doc.status)) {
      try {
        await readVersion(workspace, doc);
      } catch (error) {
        if (error.status !== 404) throw error;
        doc.status = "unchecked";
      }
    }
    if (doc.status !== "hit") {
      doc.ordinal = null;
      doc.matches = null;
    }
  }
  const latest = await collection(workspace, id);
  if (latest.generation !== c.generation || latest.access_version !== c.access_version) throw unavailable();
  return { ...job, counts, total, rows, offset };
}
