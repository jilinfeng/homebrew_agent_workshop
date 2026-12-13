import { memoryEndpoint } from "../capabilities/memory-settings.js";
import { database } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";
import { indexEnabled, unavailable } from "./catalog.js";

export const toolsEnabled = () => indexEnabled() && process.env.W7_TOOLS !== "off";

export async function visible(client, workspace, project, model) {
  if (!toolsEnabled()) return [];
  return (
    await client.query(
      `SELECT c.id,c.name,c.access_version AS access,j.total,j.processed,j.error,
      (j.requested<>j.completed OR j.lease IS NOT NULL) AS indexing,
      (SELECT count(*)::int FROM kb_documents d WHERE d.collection_id=c.id AND d.state IN ('ready','partial')) AS ready
    FROM kb_collections c JOIN kb_jobs j ON j.collection_id=c.id
    WHERE c.workspace_id=$1 AND c.enabled AND $3=ANY(c.models) AND c.endpoints->>$3=$4
      AND (c.project_id IS NOT DISTINCT FROM $2 OR (c.project_id IS NULL AND EXISTS
        (SELECT FROM kb_bindings b WHERE b.collection_id=c.id AND b.project_id=$2)))
    ORDER BY c.created_at,c.id`,
      [workspace, project, model, memoryEndpoint(model)]
    )
  ).rows;
}

// Resolve at enqueue, not when the worker happens to start.
export async function captureScope(client, workspace, session, model, choice) {
  const mode = choice?.mode ?? (session.temporary ? "off" : "auto");
  if (mode === "off") return null;
  if (!["auto", "only"].includes(mode)) throw new RequestError("invalidKnowledge", 400);
  const ids = choice?.ids;
  if (mode === "only" && (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some((id) => !uuid.test(id))))
    throw unavailable();
  const allowed = await visible(client, workspace, session.project_id, model);
  const selected = allowed.filter((row) => mode === "auto" || ids.includes(row.id));
  if (mode === "only" && selected.length !== new Set(ids).size) throw unavailable();
  if (!selected.length) return null;
  return {
    mode,
    model,
    endpoint: memoryEndpoint(model),
    sources: selected.map(({ id, access }) => ({ id, access })),
  };
}

export async function runSources(run, client = database()) {
  const scope = run.kb_scope;
  if (!scope) return [];
  if (scope.model !== run.model || scope.endpoint !== memoryEndpoint(run.model)) throw unavailable();
  const allowed = await visible(client, run.workspace_id, run.project_id, run.model);
  const selected = allowed.filter((s) => scope.sources.some((v) => s.id === v.id && s.access === v.access));
  if (scope.mode === "only" && selected.length !== scope.sources.length) throw unavailable();
  return selected;
}

export async function resolveCitation(workspace, id, runId, code) {
  if (!uuid.test(runId) || typeof code !== "string") throw unavailable();
  const {
    rows: [run],
  } = await database().query(
    `SELECT r.kb_scope,r.model,r.workspace_id,s.project_id,r.kb_refs
    FROM p1_runs r JOIN p1_sessions s ON s.id=r.session_id AND s.workspace_id=r.workspace_id
    WHERE r.workspace_id=$1 AND r.id=$2 AND r.status='completed'`,
    [workspace, runId]
  );
  const ref = run?.kb_refs?.find((b) => b.id === code && b.collection_id === id);
  if (!ref || !(await runSources(run)).some((s) => s.id === id)) throw unavailable();
  return ref;
}
