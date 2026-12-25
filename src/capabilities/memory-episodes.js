import { database, databaseScope, transaction } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";
import { hasCredential } from "./memory-credentials.js";
import { lexicalSearchText } from "./memory-policy.js";

const MAX_EPISODES_PER_SCOPE = 500;
const EPISODE_HALF_LIFE_DAYS = 30;
const DAY_MS = 86_400_000;

const retrospectivePattern =
  /(?:上次|之前|此前|当初|最初|上回|上周|上个月|前几天|那次|以前).{0,24}(?:讨论|聊|决定|选择|选了|没选|排除|方案|原因|为什么|进展|遗留|待办|总结|结论)|为什么(?:没选|排除|放弃|选了|当时)|(?:遗留|未解决|待办)(?:问题|事项|任务)|(?:回顾|回溯|历史)(?:讨论|决策|进展|记录)|\b(?:last time|previously|earlier|why did we (?:choose|pick|skip|reject)|what (?:was|were) the (?:reason|decision|open items|next steps)|follow[- ]?ups? from)\b/iu;

export function isRetrospectiveQuery(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return retrospectivePattern.test(text.normalize("NFKC"));
}

// Parse YYYY-MM-DD (or ISO timestamp) in the given timezone as a UTC Date boundary (left-closed, right-open).
export function parseDateBoundary(value, timeZone = process.env.WORKBENCH_BUDGET_TIMEZONE || "Asia/Shanghai") {
  if (!value) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split("-").map(Number);
    // Compute midnight in the target timezone by probing UTC offset at that date.
    const roughUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
    const offset = tzOffsetMs(new Date(roughUtc), timeZone);
    return new Date(roughUtc - offset);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
}

function tzOffsetMs(date, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const localUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    );
    return localUtc - date.getTime();
  } catch {
    return 0;
  }
}

export function scoreEpisodes(episodes, query, { explicitDateRange = false, now = Date.now(), vectorScores = null } = {}) {
  const normalized = String(query ?? "").normalize("NFKC").toLowerCase().trim();
  const words = new Set(normalized.match(/[a-z0-9_]{2,}/gu) ?? []);
  for (const match of normalized.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(match[1]);

  return episodes
    .map((ep) => {
      const title = String(ep.title ?? "").normalize("NFKC").toLowerCase();
      const body = ep.searchText || lexicalSearchText(ep);
      let lex = 0;
      if (normalized && (title.includes(normalized) || normalized.includes(title))) lex += 12;
      for (const w of words) {
        if (title.includes(w)) lex += 4;
        else if (body.includes(w)) lex += 1.5;
      }
      const vec = vectorScores?.get(ep.id) ?? 0;
      if (lex <= 0 && vec < 0.65 && !explicitDateRange) return null;
      const ageDays = Math.max(0, (now - new Date(ep.occurredAt).getTime()) / DAY_MS);
      const decay = explicitDateRange ? 1 : Math.pow(0.5, ageDays / EPISODE_HALF_LIFE_DAYS);
      const base = lex + Math.max(0, vec - 0.5) * 20;
      const score = explicitDateRange ? (base || 0.1) : base * (0.4 + 0.6 * decay);
      return { item: ep, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || new Date(b.item.occurredAt) - new Date(a.item.occurredAt))
    .map((r) => r.item);
}

export async function listEpisodes(workspace, projectId = null, { query = "", includeArchived = true, after = null, before = null, limit = 50 } = {}) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  if (projectId !== null && !uuid.test(projectId)) throw new RequestError("notFound", 404);
  const afterDate = parseDateBoundary(after);
  const beforeDate = parseDateBoundary(before);
  const { rows } = await database().query(
    `SELECT id, workspace_id AS "workspaceId", project_id AS "projectId", session_id AS "sessionId",
       segment_id AS "segmentId", occurred_at AS "occurredAt", end_at AS "endAt",
       title, summary, decisions, open_items AS "openItems", source_runs AS "sourceRuns",
       stage, revision, embedding, embedding_model AS "embeddingModel", embedding_dim AS "embeddingDim",
       search_text AS "searchText", created_at AS "createdAt", updated_at AS "updatedAt"
     FROM memory_episodes
     WHERE workspace_id = $1 AND project_id IS NOT DISTINCT FROM $2
       AND ($3::boolean OR stage = 'active')
       AND ($4::timestamptz IS NULL OR occurred_at >= $4)
       AND ($5::timestamptz IS NULL OR occurred_at < $5)
     ORDER BY occurred_at DESC, id
     LIMIT $6`,
    [workspace, projectId, includeArchived, afterDate, beforeDate, Math.min(200, Math.max(1, Number(limit) || 50))],
  );
  if (!query?.trim()) return rows;
  return scoreEpisodes(rows, query, { explicitDateRange: Boolean(afterDate || beforeDate) });
}

export async function recallEpisodes(client, workspace, projectId, { after = null, before = null, activeOnly = true } = {}) {
  const afterDate = parseDateBoundary(after);
  const beforeDate = parseDateBoundary(before);
  const { rows } = await client.query(
    `SELECT id, project_id AS "projectId", session_id AS "sessionId", segment_id AS "segmentId",
       occurred_at AS "occurredAt", end_at AS "endAt", title, summary, decisions,
       open_items AS "openItems", source_runs AS "sourceRuns", stage, revision,
       search_text AS "searchText", embedding, embedding_model AS "embeddingModel", embedding_dim AS "embeddingDim"
     FROM memory_episodes
     WHERE workspace_id = $1 AND (project_id IS NULL OR project_id = $2)
       AND ($3::boolean = false OR stage = 'active')
       AND ($4::timestamptz IS NULL OR occurred_at >= $4)
       AND ($5::timestamptz IS NULL OR occurred_at < $5)
     ORDER BY occurred_at DESC, id
     LIMIT 200`,
    [workspace, projectId, activeOnly, afterDate, beforeDate],
  );
  return rows;
}

export async function saveEpisode(client, { workspace, projectId, sessionId, segmentId, occurredAt, endAt, title, summary, decisions, openItems, sourceRuns }) {
  if (!segmentId || !sessionId || !sourceRuns?.length) return null;
  if ([title, summary].some((s) => !s || hasCredential(s))) return null;
  const tombstone = await client.query(
    "SELECT 1 FROM memory_deleted_segments WHERE workspace_id = $1 AND segment_id = $2",
    [workspace, segmentId],
  );
  if (tombstone.rowCount) return null;

  const cleanDecisions = (decisions ?? []).filter((d) => d?.text && !hasCredential(d.text) && !hasCredential(d.reason ?? ""));
  const cleanOpenItems = (openItems ?? []).filter((o) => o?.text && !hasCredential(o.text));

  // Enforce scope cap (500): evict oldest archived episodes first; pause inserts if still full.
  const { rows: [{ count }] } = await client.query(
    "SELECT count(*)::int AS count FROM memory_episodes WHERE workspace_id = $1 AND project_id IS NOT DISTINCT FROM $2",
    [workspace, projectId],
  );
  if (count >= MAX_EPISODES_PER_SCOPE) {
    const evicted = await client.query(
      `DELETE FROM memory_episodes WHERE id = (
         SELECT id FROM memory_episodes
         WHERE workspace_id = $1 AND project_id IS NOT DISTINCT FROM $2 AND stage = 'archived'
         ORDER BY end_at ASC, id LIMIT 1
       )`,
      [workspace, projectId],
    );
    if (!evicted.rowCount) return { skipped: "capacity" };
  }

  const searchText = lexicalSearchText({ title, summary, decisions: cleanDecisions, openItems: cleanOpenItems });
  const { rows: [saved] } = await client.query(
    `INSERT INTO memory_episodes(
       workspace_id, project_id, session_id, segment_id, occurred_at, end_at,
       title, summary, decisions, open_items, source_runs, search_text
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)
     ON CONFLICT (workspace_id, segment_id) DO NOTHING
     RETURNING id, revision, segment_id AS "segmentId", title, summary`,
    [
      workspace,
      projectId,
      sessionId,
      segmentId,
      occurredAt,
      endAt,
      title.slice(0, 100),
      summary.slice(0, 400),
      JSON.stringify(cleanDecisions),
      JSON.stringify(cleanOpenItems),
      [...new Set(sourceRuns)],
      searchText,
    ],
  );
  return saved ?? null;
}

export async function deleteEpisode(workspace, episodeId) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  if (!uuid.test(episodeId)) throw new RequestError("notFound", 404);
  return transaction(database(), async (client) => {
    const { rows: [removed] } = await client.query(
      `DELETE FROM memory_episodes WHERE workspace_id = $1 AND id = $2
       RETURNING segment_id AS "segmentId"`,
      [workspace, episodeId],
    );
    if (!removed) throw new RequestError("notFound", 404);
    await client.query(
      `INSERT INTO memory_deleted_segments(workspace_id, segment_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [workspace, removed.segmentId],
    );
    return { ok: true };
  });
}
