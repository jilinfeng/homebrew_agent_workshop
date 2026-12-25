import { database, databaseScope, transaction } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";
import { digest } from "./memory-files.js";
import { saveMemory, memoryTopic } from "./memory.js";
import { normalizeTopicKey } from "./memory-policy.js";

export function conflictDedupeKey({ projectId, targetId, proposedTitle, proposedContent, evidence }) {
  return digest(JSON.stringify([
    projectId ?? null,
    targetId ?? null,
    normalizeTopicKey(proposedTitle),
    String(proposedContent ?? "").trim(),
    [...(evidence ?? [])].sort(),
  ]));
}

export async function listConflicts(workspace, projectId = null, { includeResolved = false } = {}) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  if (projectId !== null && !uuid.test(projectId)) throw new RequestError("notFound", 404);
  const { rows } = await database().query(
    `SELECT c.id, c.workspace_id AS "workspaceId", c.project_id AS "projectId",
       c.target_id AS "targetId", c.target_revision AS "targetRevision",
       c.kind, c.proposed_title AS "proposedTitle", c.proposed_summary AS "proposedSummary",
       c.proposed_content AS "proposedContent", c.reason, c.confidence,
       c.evidence, c.option_runs AS "optionRuns", c.quote,
       c.status, c.created_at AS "createdAt", c.resolved_at AS "resolvedAt",
       m.revision AS "currentRevision", m.locked AS "targetLocked", m.stage AS "targetStage"
     FROM memory_conflicts c
     LEFT JOIN p3_memories m ON m.id = c.target_id AND m.workspace_id = c.workspace_id
     WHERE c.workspace_id = $1 AND c.project_id IS NOT DISTINCT FROM $2
       AND ($3::boolean OR c.status = 'open')
     ORDER BY c.created_at DESC, c.id
     LIMIT 100`,
    [workspace, projectId, includeResolved],
  );
  return rows;
}

export async function resolveConflict(workspace, conflictId, input) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  if (!uuid.test(conflictId)) throw new RequestError("notFound", 404);
  const decision = input?.decision ?? input?.action;
  if (!["keep_old", "accept_new", "split"].includes(decision)) throw new RequestError("invalidMemory", 400);

  if (decision === "keep_old") {
    return transaction(database(), async (client) => {
      const { rowCount } = await client.query(
        `UPDATE memory_conflicts SET status = 'kept_old', resolved_at = clock_timestamp()
         WHERE workspace_id = $1 AND id = $2 AND status = 'open'`,
        [workspace, conflictId],
      );
      if (!rowCount) throw new RequestError("memoryConflict", 409);
      return { ok: true, status: "kept_old" };
    });
  }

  // Load conflict record first, then atomically re-validate and write inside saveMemory transaction.
  const { rows: [record] } = await database().query(
    `SELECT * FROM memory_conflicts WHERE workspace_id = $1 AND id = $2`,
    [workspace, conflictId],
  );
  if (!record) throw new RequestError("notFound", 404);
  if (record.status !== "open") throw new RequestError("memoryConflict", 409);

  const projectId = record.project_id ?? null;
  if (decision === "accept_new") {
    if (!record.target_id || !record.target_revision) throw new RequestError("memoryConflict", 409);
    const saved = await saveMemory(
      workspace,
      record.target_id,
      {
        projectId,
        revision: record.target_revision,
        kind: record.kind,
        title: (input?.title ?? record.proposed_title).trim(),
        summary: (input?.summary ?? record.proposed_summary ?? "").trim(),
        content: (input?.content ?? record.proposed_content).trim(),
        locked: input?.locked !== false,
      },
      async (client, items) => {
        const { rows: [live] } = await client.query(
          `SELECT status, evidence, option_runs FROM memory_conflicts
           WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
          [workspace, conflictId],
        );
        if (!live || live.status !== "open") throw new RequestError("memoryConflict", 409);
        const target = items.find((m) => m.id === record.target_id);
        if (!target || target.revision !== record.target_revision || target.stage === "archived") {
          throw new RequestError("memoryConflict", 409);
        }
        // Check deletion fences and confirm evidence runs still exist.
        const topic = memoryTopic(projectId, target.title);
        const blocked = await client.query(
          `SELECT permanent FROM memory_blocks WHERE workspace_id = $1 AND topic = $2`,
          [workspace, topic],
        );
        if (blocked.rows[0]?.permanent) throw new RequestError("memoryConflict", 409);
        const allSources = [...new Set([...(live.evidence ?? []), ...(live.option_runs ?? [])])];
        if (allSources.length) {
          const valid = await client.query(
            `SELECT count(*)::int AS n FROM p1_runs WHERE workspace_id = $1 AND id = ANY($2)`,
            [workspace, allSources],
          );
          if (valid.rows[0].n !== allSources.length) throw new RequestError("memoryConflict", 409);
        }
        const closed = await client.query(
          `UPDATE memory_conflicts SET status = 'accepted_new', resolved_at = clock_timestamp()
           WHERE workspace_id = $1 AND id = $2 AND status = 'open'`,
          [workspace, conflictId],
        );
        if (!closed.rowCount) throw new RequestError("memoryConflict", 409);
        return true;
      },
      { actor: "user", evidence: record.evidence, optionRuns: record.option_runs },
    );
    return { ok: true, status: "accepted_new", memory: saved };
  }

  // decision === "split": create a separate note with the proposed text while keeping the old note untouched.
  const splitTitle = (input?.title ?? `${record.proposed_title}`).trim().slice(0, 100);
  const saved = await saveMemory(
    workspace,
    null,
    {
      projectId,
      kind: record.kind,
      title: splitTitle,
      summary: (input?.summary ?? record.proposed_summary ?? "").trim(),
      content: (input?.content ?? record.proposed_content).trim(),
      locked: input?.locked !== false,
    },
    async (client) => {
      const { rows: [live] } = await client.query(
        `SELECT status FROM memory_conflicts WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [workspace, conflictId],
      );
      if (!live || live.status !== "open") throw new RequestError("memoryConflict", 409);
      const closed = await client.query(
        `UPDATE memory_conflicts SET status = 'split', resolved_at = clock_timestamp()
         WHERE workspace_id = $1 AND id = $2 AND status = 'open'`,
        [workspace, conflictId],
      );
      if (!closed.rowCount) throw new RequestError("memoryConflict", 409);
      return true;
    },
    { actor: "user", evidence: record.evidence, optionRuns: record.option_runs },
  );
  return { ok: true, status: "split", memory: saved };
}
