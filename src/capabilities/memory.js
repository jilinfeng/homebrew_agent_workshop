import { readRecallFiles } from "./memory-recall-cache.js";
import { memorySettings } from "./memory-settings.js";
import { copyPreference, focusSubjects, generalPreference, impersonalQuestion, reportOnly } from "./memory-relevance.js";
import { capacityVictim, lifecycle } from "./memory-lifecycle.js";
import { lexicalSearchText, normalizeTopicKey } from "./memory-policy.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { database, databaseScope, transaction } from "../database/client.js";
import { allowGrowth, fileSize, lockStorage } from "../resources/storage.js";
import { RequestError, uuid } from "../workbench/request.js";
import { digest, entryName, memoryFolder, memoryDirectory, memoryDocument, memoryIndex, publishFile, readMemoryFile, reconcileFiles } from "./memory-files.js";

export function validateMemory(input) {
  const text = (value) => typeof value === "string" ? value.trim() : "";
  const title = text(input?.title);
  const content = text(input?.content);
  const summary = text(input?.summary);
  if (!["preference", "fact", "decision"].includes(input?.kind) || !title || title.length > 100 ||
      !content || Buffer.byteLength(content) > 16384 || summary.length > 160 ||
      [title, content, summary].some((s) => s.includes("\0") || !s.isWellFormed())) {
    throw new RequestError("invalidMemory", 400);
  }
  return { kind: input.kind, title, content, summary, locked: input.locked !== false };
}

export const visibleMemory = "stage <> 'archived' AND (deadline IS NULL OR deadline > now())";

async function scopeFiles(client, workspace, projectId, visibleOnly = false) {
  if (projectId !== null && (!uuid.test(projectId) || !(await client.query(
    "SELECT FROM p5_projects WHERE workspace_id=$1 AND id=$2", [workspace, projectId])).rowCount)) {
    throw new RequestError("notFound", 404);
  }
  const { rows } = await client.query(`
    SELECT id, kind, revision, locked, hash, stage, deadline, evidence, standing, explicit_evidence AS "explicitEvidence",
      option_runs AS "optionRuns", topic_key AS "topicKey",
      supported_at AS "supportedAt", previous_hash AS "previousHash", deadline<=now() AS expired,
      previous_hash IS NOT NULL AND undo_until>now() AS "canUndo", source_run AS "sourceRun", project_id AS "projectId", updated_at AS "updatedAt"
    FROM p3_memories WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2
    ${visibleOnly ? "AND " + visibleMemory : ""}
    ORDER BY updated_at DESC, id`, [workspace, projectId]);
  const dir = await memoryDirectory(workspace, projectId);
  const items = [];
  for (let i = 0; i < rows.length; i += 4) {
    items.push(...await Promise.all(rows.slice(i, i + 4).map((row) => readMemoryFile(dir, row))));
  }
  return { dir, items };
}

export async function listMemories(workspace, projectId = null) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, [projectId]);
}

export async function listMemoryRevisions(workspace, memoryId, projectId = null) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  if (!uuid.test(memoryId)) throw new RequestError("notFound", 404);
  return transaction(database(), async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))", [workspace]);
    const { rows } = await client.query(
      `SELECT memory_id AS "memoryId", revision, hash, kind, title, summary, stage, locked,
         evidence, explicit_evidence AS "explicitEvidence", option_runs AS "optionRuns",
         supported_at AS "supportedAt", actor, source_run AS "sourceRun", created_at AS "createdAt"
       FROM memory_revisions
       WHERE workspace_id = $1 AND memory_id = $2 AND project_id IS NOT DISTINCT FROM $3
       ORDER BY revision DESC LIMIT 20`,
      [workspace, memoryId, projectId],
    );
    return rows;
  });
}

export async function recallScope(workspace, projectId) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, projectId === null ? [null] : [projectId, null], true);
}

const readers = new Map();
export async function recallForRun(workspace, projectId, model, deadline, skipped) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  const queue = readers.get(workspace) ?? { active: 0, waiting: new Set() };
  readers.set(workspace, queue);
  if (queue.active < 6) {
    queue.active++;
  } else {
    const granted = await new Promise(resolve => {
      const grant = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        queue.waiting.delete(grant);
        resolve(false);
      }, Math.max(1, deadline - performance.now()));
      queue.waiting.add(grant);
    });
    if (!granted) return;
  }
  try {
    if (performance.now() < deadline) return await readForRun(workspace, projectId, model, deadline, skipped);
  } finally {
    const next = queue.waiting.values().next().value;
    if (next) {
      queue.waiting.delete(next);
      next();
    } else if (--queue.active === 0) {
      readers.delete(workspace);
    }
  }
}

async function readForRun(workspace, projectId, model, deadline, skipped) {
  const check = () => {
    if (performance.now() >= deadline) throw new Error("Memory recall deadline");
  };
  return transaction(database(), async client => {
    check();
    const settings = await memorySettings(workspace, client);
    if (!settings.enabled || settings.excluded.includes(projectId) || !settings.models.includes(model)) {
      skipped?.(!settings.enabled ? "disabled" : settings.excluded.includes(projectId) ? "excluded" : "unapproved");
      return;
    }
    check();
    const timeout = Math.max(1, Math.floor(deadline - performance.now()));
    await client.query("SELECT set_config('lock_timeout',$1,true)", [timeout + "ms"]);
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))", [workspace]);
    check();
    if (projectId !== null && (!uuid.test(projectId) || !(await client.query(
      "SELECT FROM p5_projects WHERE workspace_id=$1 AND id=$2", [workspace, projectId])).rowCount)) {
      throw new RequestError("notFound", 404);
    }
    const { rows } = await client.query(`
      SELECT id, kind, revision, locked, hash, project_id AS "projectId",
        embedding, embedding_model AS "embeddingModel", embedding_dim AS "embeddingDim"
      FROM p3_memories WHERE workspace_id=$1 AND (project_id IS NULL OR project_id=$2) AND ${visibleMemory}
      ORDER BY updated_at DESC, id`, [workspace, projectId]);
    check();
    const metaById = new Map(rows.map((r) => [r.id, r]));
    const scopes = projectId === null ? [null] : [projectId, null];
    const groups = await Promise.all(scopes.map(async scope => {
      const pointers = rows.filter(row => row.projectId === scope).map(({ id, revision, hash, projectId }) => ({
        id, revision, hash, projectId,
      }));
      if (!pointers.length) return [];
      const dir = await memoryDirectory(workspace, scope, { create: false });
      check();
      return readRecallFiles(dir, pointers, settings.version, deadline);
    }));
    const items = groups.flat();
    return { items, settings, vectorMeta: metaById };
  });
}

async function readScopes(workspace, scopes, visibleOnly = false) {
  return transaction(database(), async (client) => {
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))", [workspace]);
    const items = [];
    for (const projectId of scopes) {
      const scope = await scopeFiles(client, workspace, projectId, visibleOnly);
      for (const item of scope.items) items.push(item);
    }
    return items;
  });
}

async function retainedRevisionsForScope(client, workspace, projectId) {
  const { rows } = await client.query(
    `SELECT memory_id AS "memoryId", revision, stage FROM memory_revisions
     WHERE workspace_id = $1 AND project_id IS NOT DISTINCT FROM $2`,
    [workspace, projectId],
  );
  return rows;
}

async function reconcile(workspace, projectId) {
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    const retained = await retainedRevisionsForScope(client, workspace, projectId);
    await reconcileFiles(dir, items, retained);
  });
}

async function recordRevision(client, { workspace, item, hash, stage, evidence, explicitEvidence, optionRuns, supportedAt, actor, sourceRun }) {
  await client.query(
    `INSERT INTO memory_revisions(
       memory_id, workspace_id, project_id, revision, hash, kind, title, summary,
       stage, locked, evidence, explicit_evidence, option_runs, supported_at, actor, source_run
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (memory_id, revision) DO NOTHING`,
    [
      item.id, workspace, item.projectId ?? null, item.revision, hash, item.kind,
      item.title, item.summary ?? "", stage, item.locked,
      evidence ?? [], explicitEvidence ?? [], optionRuns ?? [],
      supportedAt ?? null, actor, sourceRun ?? null,
    ],
  );
  // Keep at most 20 revisions per memory (never remove the active revision).
  await client.query(
    `DELETE FROM memory_revisions
     WHERE memory_id = $1 AND revision <> $2
       AND revision NOT IN (
         SELECT revision FROM memory_revisions WHERE memory_id = $1 ORDER BY revision DESC LIMIT 20
       )`,
    [item.id, item.revision],
  );
}

async function archive(client, workspace, dir, old) {
  const entry = { ...old, revision: old.revision + 1, stage: "archived" };
  const raw = memoryDocument(entry);
  const hash = digest(raw);
  await publishFile(join(dir, "archive"), entryName(entry), raw);
  await client.query(`UPDATE p3_memories SET stage='archived',deadline=now()+interval '90 days',
    revision=$2,hash=$3,previous_hash=NULL,undo_until=NULL,updated_at=now() WHERE id=$1`,
  [old.id, entry.revision, hash]);
  await recordRevision(client, {
    workspace, item: entry, hash, stage: "archived",
    evidence: old.evidence, explicitEvidence: old.explicitEvidence, optionRuns: old.optionRuns,
    supportedAt: old.supportedAt, actor: "user", sourceRun: old.sourceRun,
  });
  old.stage = "archived";
}

async function changeMemory(workspace, id, input, action, authorize, learned = null, meta = null) {
  const projectId = input?.projectId ?? null;
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  const result = await transaction(database(), async (client) => {
    const limit = await lockStorage(client, workspace);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    if (await authorize?.(client, items) === false) return null;
    const old = items.find((item) => item.id === id);
    if (id && !old) throw new RequestError("notFound", 404);
    if (old && old.revision !== input?.revision) throw new RequestError("memoryConflict", 409);
    if (action === "forget") {
      await fence(client, workspace, projectId, old.title, input.neverLearn === true);
      await client.query("DELETE FROM p3_memories WHERE id=$1 AND workspace_id=$2", [id, workspace]);
      return { ok: true };
    }
    const inactive = old?.stage === "archived" || old?.expired === true;
    if (inactive !== (action === "restore") || (old?.stage === "archived" && old.expired)) {
      throw new RequestError("memoryConflict", 409);
    }
    if (action === "archive") {
      await archive(client, workspace, dir, old);
      return { ok: true };
    }
    let value = input;
    let actor = meta?.actor ?? (learned ? "organizer" : "user");
    let carriedEvidence = meta?.evidence ?? [];
    let carriedExplicit = [];
    let carriedOptionRuns = meta?.optionRuns ?? [];
    let carriedSupportedAt = null;
    let carriedSourceRun = null;

    if (action === "restore") {
      value = { ...old, locked: true };
      carriedEvidence = old.evidence ?? [];
      carriedExplicit = old.explicitEvidence ?? [];
      carriedOptionRuns = old.optionRuns ?? [];
      carriedSupportedAt = old.supportedAt ?? null;
      carriedSourceRun = old.sourceRun ?? null;
    }
    if (action === "undo" || action === "rollback") {
      actor = "rollback";
      let targetRevRow;
      if (action === "rollback") {
        const targetRevision = input?.targetRevision;
        if (!Number.isInteger(targetRevision) || targetRevision < 1 || targetRevision >= old.revision) {
          throw new RequestError("invalidMemory", 400);
        }
        targetRevRow = (await client.query(
          `SELECT revision, hash, stage, evidence, explicit_evidence AS "explicitEvidence",
             option_runs AS "optionRuns", supported_at AS "supportedAt", source_run AS "sourceRun"
           FROM memory_revisions WHERE workspace_id=$1 AND memory_id=$2 AND revision=$3`,
          [workspace, id, targetRevision],
        )).rows[0];
        if (!targetRevRow) throw new RequestError("notFound", 404);
      } else {
        if (!old.canUndo) throw new RequestError("memoryConflict", 409);
        targetRevRow = (await client.query(
          `SELECT revision, hash, stage, evidence, explicit_evidence AS "explicitEvidence",
             option_runs AS "optionRuns", supported_at AS "supportedAt", source_run AS "sourceRun"
           FROM memory_revisions WHERE workspace_id=$1 AND memory_id=$2 AND revision=$3`,
          [workspace, id, old.revision - 1],
        )).rows[0] ?? {
          revision: old.revision - 1,
          hash: old.previousHash,
          stage: "active",
          evidence: [],
          explicitEvidence: [],
          optionRuns: [],
          supportedAt: null,
          sourceRun: null,
        };
      }
      // Verify required source runs still exist before rolling back to an automated revision.
      const requiredRuns = [...new Set([...(targetRevRow.evidence ?? []), ...(targetRevRow.optionRuns ?? [])])];
      if (requiredRuns.length) {
        const valid = await client.query(
          "SELECT count(*)::int AS n FROM p1_runs WHERE workspace_id=$1 AND id=ANY($2)",
          [workspace, requiredRuns],
        );
        if (valid.rows[0].n !== requiredRuns.length) throw new RequestError("memoryConflict", 409);
      }
      const previous = await readMemoryFile(dir, {
        id,
        revision: targetRevRow.revision,
        hash: targetRevRow.hash,
        stage: targetRevRow.stage === "archived" ? "archived" : "active",
      });
      value = { ...previous, locked: true };
      carriedEvidence = targetRevRow.evidence ?? [];
      carriedExplicit = targetRevRow.explicitEvidence ?? [];
      carriedOptionRuns = targetRevRow.optionRuns ?? [];
      carriedSupportedAt = targetRevRow.supportedAt ?? null;
      carriedSourceRun = targetRevRow.sourceRun ?? null;
    }

    let life = null;
    if (learned) {
      if (old && (!old.sourceRun || old.locked || old.expired)) return null;
      const same = old?.content === input.content;
      const ids = [...new Set([...learned.runs, ...(same ? old.evidence : [])])];
      const optionIds = [...new Set([...(learned.optionRuns ?? []), ...(same ? (old.optionRuns ?? []) : [])])];
      const { rows } = await client.query(`SELECT r.id,r.created_at,r.session_id FROM p1_runs r
        JOIN p1_sessions s ON s.id=r.session_id WHERE r.workspace_id=$1 AND r.id=ANY($2)
        AND s.project_id IS NOT DISTINCT FROM $3 AND r.status='completed' AND NOT s.temporary
        AND NOT EXISTS(SELECT FROM p2_runs a WHERE a.execution_id=r.id)`, [workspace, ids, projectId]);
      if (rows.length !== ids.length) return null;
      if (optionIds.length) {
        const opts = await client.query(`SELECT r.id FROM p1_runs r
          JOIN p1_sessions s ON s.id=r.session_id WHERE r.workspace_id=$1 AND r.id=ANY($2)
          AND s.project_id IS NOT DISTINCT FROM $3 AND r.status='completed' AND NOT s.temporary
          AND NOT EXISTS(SELECT FROM p2_runs a WHERE a.execution_id=r.id)`, [workspace, optionIds, projectId]);
        if (opts.rowCount !== optionIds.length) return null;
      }
      const explicit = new Set([...(learned.explicitRuns ?? []), ...(same ? old.explicitEvidence : [])]);
      for (const row of rows) row.explicit = explicit.has(row.id);
      life = lifecycle(input.kind, rows, same ? old : null);
      if (!life) return null;
      life.optionRuns = optionIds;
      if (same) {
        await client.query(`UPDATE p3_memories SET stage=$2,standing=$3,deadline=$4,
          evidence=$5,supported_at=$6,source_run=$7,explicit_evidence=$8,option_runs=$9 WHERE id=$1`,
        [id, life.stage, life.standing, life.deadline, life.evidence, life.supportedAt, life.sourceRun, life.explicitEvidence, life.optionRuns]);
        return { ...old, stage: life.stage, evidence: life.evidence, explicitEvidence: life.explicitEvidence, optionRuns: life.optionRuns, supportedAt: life.supportedAt };
      }
      if (old && (!learned.explicit || life.supportedAt < old.supportedAt)) return null;
      if (old && life.supportedAt.getTime() === old.supportedAt.getTime() && !learned.allowSameTime) return null;
      if (!old) {
        const victim = capacityVictim(items, projectId);
        if (victim === null) return null;
        if (victim) await archive(client, workspace, dir, victim);
      }
    }

    const item = { ...validateMemory(value), projectId, id: id || randomUUID(), revision: (old?.revision ?? 0) + 1 };
    const raw = memoryDocument(item);
    const hash = digest(raw);
    const entries = join(dir, "entries");
    const next = [item, ...items.filter((m) => m.id !== id)];
    const retain = Boolean(old);
    const growth = Buffer.byteLength(raw) + Buffer.byteLength(memoryIndex(next)) -
      await fileSize(join(dir, "MEMORY.md")) -
      (old && !retain ? await fileSize(join(dir, memoryFolder(old), entryName(old))) : 0);
    await allowGrowth(workspace, limit, growth);
    await publishFile(entries, entryName(item), raw);
    const topicKey = normalizeTopicKey(item.title);
    const searchText = lexicalSearchText(item);
    const stage = life?.stage ?? "long";
    const ev = life?.evidence ?? carriedEvidence;
    const explicitEv = life?.explicitEvidence ?? carriedExplicit;
    const optRuns = life?.optionRuns ?? carriedOptionRuns;
    const supAt = life?.supportedAt ?? carriedSupportedAt;
    const srcRun = life?.sourceRun ?? carriedSourceRun;

    const { rows: [saved] } = await client.query(id ? `
      UPDATE p3_memories SET source_run=$7, kind=$3, locked=$4, hash=$5, revision=$6, updated_at=clock_timestamp(),
        previous_hash=CASE WHEN $8 THEN hash ELSE previous_hash END,
        undo_until=CASE WHEN $8 THEN now()+interval '30 days' ELSE undo_until END,
        topic_key=$9, search_text=$10,
        embedding=NULL, embedding_model=NULL, embedding_dim=NULL, embedding_hash=NULL,
        stage=$11, deadline=$12, standing=$13, evidence=$14, explicit_evidence=$15, option_runs=$16, supported_at=$17
      WHERE workspace_id=$1 AND id=$2 RETURNING updated_at AS "updatedAt"` : `
      INSERT INTO p3_memories(
        workspace_id,id,kind,locked,hash,revision,source_run,project_id,
        topic_key,search_text,stage,deadline,standing,evidence,explicit_evidence,option_runs,supported_at
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING updated_at AS "updatedAt"`,
    id ? [
      workspace, item.id, item.kind, item.locked, hash, item.revision, srcRun,
      Boolean(old && learned), topicKey, searchText, stage, life?.deadline ?? null, life?.standing ?? false,
      ev, explicitEv, optRuns, supAt,
    ] : [
      workspace, item.id, item.kind, item.locked, hash, item.revision, srcRun,
      projectId, topicKey, searchText, stage, life?.deadline ?? null, life?.standing ?? false,
      ev, explicitEv, optRuns, supAt,
    ]);
    if (!saved) throw new RequestError("memoryConflict", 409);
    await recordRevision(client, {
      workspace, item, hash, stage,
      evidence: ev, explicitEvidence: explicitEv, optionRuns: optRuns,
      supportedAt: supAt, actor, sourceRun: srcRun,
    });
    return {
      ...item, ...saved, hash, stage,
      topicKey, evidence: ev, explicitEvidence: explicitEv, optionRuns: optRuns,
      supportedAt: supAt, sourceRun: srcRun,
    };
  });
  if (result) await reconcile(workspace, projectId);
  return result;
}

export async function maintainScope(workspace, projectId) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    await client.query("SELECT workbench_scope.purge_archived($1)", [projectId]);
    await client.query(`UPDATE p3_memories SET previous_hash=NULL,undo_until=NULL
      WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND undo_until<=now()`, [workspace, projectId]);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    for (const old of items) if (old.expired && old.stage !== "archived") await archive(client, workspace, dir, old);
  });
  await reconcile(workspace, projectId);
}

export const memoryTopic = (project, title) => digest(JSON.stringify([project, title.normalize("NFKC").trim().toLowerCase()]));
async function fence(client, workspace, project, title, permanent) {
  await client.query(`INSERT INTO memory_blocks(workspace_id,topic,permanent) VALUES($1,$2,$3)
    ON CONFLICT(workspace_id,topic) DO UPDATE SET cutoff=clock_timestamp(),permanent=excluded.permanent`,
  [workspace, memoryTopic(project, title), permanent]);
}

export async function manageScope(workspace, input) {
  const project = input?.projectId ?? null;
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    const { items } = await scopeFiles(client, workspace, project);
    if (input?.action === "allow" && typeof input.title === "string" && input.title.trim()) {
      await client.query(`UPDATE memory_blocks SET cutoff=clock_timestamp(),permanent=false
        WHERE workspace_id=$1 AND topic=$2`, [workspace, memoryTopic(project, input.title)]);
      return;
    }
    if (input?.action !== "clear" || !Array.isArray(input.versions) ||
        input.versions.some((v) => !Array.isArray(v) || v.length !== 2 || !uuid.test(v[0]) || !Number.isInteger(v[1]))) {
      throw new RequestError("invalidMemory", 400);
    }
    const versions = new Map(input.versions);
    if (items.length !== versions.size || items.some((m) => m.revision !== versions.get(m.id))) {
      throw new RequestError("memoryConflict", 409);
    }
    await fence(client, workspace, project, "", false);
    await client.query("DELETE FROM memory_candidates WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2", [workspace, project]);
    await client.query("DELETE FROM memory_conflicts WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2", [workspace, project]);
    await client.query("DELETE FROM memory_episodes WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2", [workspace, project]);
    await client.query("DELETE FROM p3_memories WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2", [workspace, project]);
  });
  if (input.action === "clear") await reconcile(workspace, project);
  return { ok: true };
}

export const saveLearnedMemory = (workspace, input, authorize) =>
  changeMemory(workspace, input.id ?? null, { ...input, locked: false }, "learn", authorize, input);
export const saveMemory = (workspace, id, input, authorize, meta) =>
  changeMemory(workspace, id, input, "save", authorize, null, meta);
export const deleteMemory = (workspace, id, input) => changeMemory(workspace, id, input, "forget");
export function manageMemory(workspace, id, input) {
  if (!["archive", "restore", "undo", "rollback"].includes(input?.action)) throw new RequestError("invalidMemory", 400);
  return changeMemory(workspace, id, input, input.action);
}

// Generic stop-words for Chinese/English lexical scoring (domain-agnostic).
const genericTerms = new Set(("以后 今后 请记 记住 我的 约定 通常 一般 喜欢 偏好 默认 固定 " +
  "什么 怎么 如何 之前 之后 哪些 必须 一定 定要 务必 禁止 不得 要求 尽量 首选 优先 " +
  "采用 使用 选用 选择 统一 全部 显示 格式 设置 设为 输出 文件 时间 分钟 小时 " +
  "失败 成功 处理 规则 方法 方式 顺序 至少 最多 国内 国际 年度 月度 存成 保存 " +
  "应该 可以 需要 进行 这个 那个 还是 不是 请问 单位 作为 个人 一律").split(" "));

function lexicalScores(items, topic, preferences) {
  const normalize = (s) => String(s ?? "").normalize("NFKC").toLowerCase();
  const query = normalize(topic.trim());
  const words = new Set(query.match(/[a-z0-9_]+/g));
  for (const match of query.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(match[1]);
  if (query.length > 2) {
    for (const word of ["喜欢", "偏好", "一般", "通常", "默认", "什么", "之前", "以后", "我的", "约定"]) words.delete(word);
  }
  if (preferences && query.length > 2) {
    for (const word of words) {
      if (genericTerms.has(word) || /^[0-9]+$/u.test(word)) words.delete(word);
    }
  }
  return items.map((item) => {
    const title = normalize(item.title);
    const body = normalize((item.summary || "") + " " + (item.content || ""));
    let score = preferences && generalPreference(item) ? 1 : 0;
    const subjects = [title];
    if (query && (title.includes(query) || query.includes(title))) score += 16;
    if (query && body.includes(query)) score += 8;
    let matches = 0;
    let exactWord = false;
    for (const word of words) {
      if (title.includes(word)) score += 4;
      else if (body.includes(word)) {
        matches++;
        if (/^[a-z][a-z0-9_]{2,}$/u.test(word) && body.split(/[^a-z0-9_]+/u).includes(word)) exactWord = true;
      }
    }
    if (!preferences || score || matches > 1 || query.length <= 2 || exactWord) score += matches;
    return { item, score, subjects };
  });
}

// Generic mutually-exclusive scope veto (never infers equivalence).
const scopes = [["室内", "室外"], ["工作日", "周末"], ["线上", "线下"], ["国内", "国际"], ["本地", "云端"]];
export function outsideScope(query, item) {
  const text = String(item.content ?? "").replace(/^(?:以后|今后|默认)/u, "");
  for (const pair of scopes) {
    const own = pair.find((word) => text.startsWith(word));
    if (!own || query.includes(own)) continue;
    const other = pair.find((word) => word !== own);
    const name = item.title.startsWith(own) ? item.title.slice(own.length) : item.title;
    if (name.length >= 2 && text.startsWith(own + name) && query.includes(other + name)) return true;
  }
  return false;
}

// Explicit entity label isolation (e.g., 甲店 vs 乙店, A项目 vs B项目).
export function entityLabels(text) {
  const names = String(text ?? "").normalize("NFKC").toLowerCase();
  return [...names.matchAll(/(?<![a-z0-9])(?:[甲乙丙丁戊己庚辛壬癸]|[a-z]|\d+号)(?:门店|分店|店|项目|客户)|(?:门店|项目|客户)(?:[甲乙丙丁戊己庚辛壬癸]|[a-z](?![a-z0-9]))/gu)]
    .map((m) => m[0]);
}

const vectorBoost = (similarity) => Math.max(0, similarity - 0.5) * 24;

export function searchMemories(items, topic, preferences = false, vectors) {
  return searchPlan(items, topic, preferences, vectors?.size).rank(vectors);
}

export function searchPlan(items, topic, preferences = true, withVectors = false) {
  const labels = new Set(entityLabels(topic));
  const subjects = new Map();
  if (labels.size) {
    for (const item of items) {
      const names = entityLabels(item.title);
      if (names.length === 1) subjects.set(item, names[0]);
    }
  }
  const report = preferences && reportOnly(topic);
  function applicable(item) {
    if (subjects.has(item) && !labels.has(subjects.get(item))) return false;
    if (report && copyPreference(item)) return false;
    return true;
  }
  if (preferences && impersonalQuestion(topic)) {
    return { needsVectors: false, rank: () => items.filter(generalPreference), permitsLookup: applicable };
  }
  const ranked = lexicalScores(preferences ? items.filter(applicable) : items, topic, preferences);
  for (const row of ranked) {
    if (subjects.has(row.item)) row.subjects.push(subjects.get(row.item));
    if (preferences && outsideScope(topic, row.item) && !generalPreference(row.item)) {
      row.score = 0;
      row.veto = true;
    }
  }
  const relevant = preferences ? focusSubjects(ranked, topic) : ranked;
  const descending = (a, b) => b.score - a.score;
  function needsVectors() {
    if (relevant.some((row) => !row.veto && !row.score)) return true;
    const ordered = relevant.filter((row) => row.score).sort(descending);
    return ordered.some((row, i) => i > 0 && !row.veto && ordered[i - 1].score - row.score <= vectorBoost(1));
  }
  function rank(vectors) {
    if (!vectors?.size) return relevant.filter((row) => row.score > 0).sort(descending).map((row) => row.item);
    const [best, second = 0] = [...vectors.values()].sort((a, b) => b - a);
    return relevant.map((row) => {
      const similarity = vectors.get(row.item.id);
      if (row.veto || similarity == null) return row;
      const clear = similarity === best && best >= (vectors.size === 1 ? 0.75 : 0.65) && best - second >= 0.05;
      return row.score || clear ? { item: row.item, score: row.score + vectorBoost(similarity) } : row;
    }).filter((row) => row.score > 0).sort(descending).map((row) => row.item);
  }
  const focused = relevant.length < ranked.length || relevant.some((row) => row.veto);
  const focusedIds = focused && preferences ? new Set(relevant.filter((row) => !row.veto).map((row) => row.item.id)) : null;
  const nested = focusedIds && new Set(ranked.filter(({ item, veto }) =>
    !veto && !focusedIds.has(item.id) && item.title.length >= 2 && topic.includes(item.title),
  ).map((row) => row.item.id));
  function permitsLookup(item, args) {
    if (!applicable(item)) return false;
    return !focusedIds || focusedIds.has(item.id) ||
      (nested.has(item.id) && (args.query === item.title || args.id === item.id));
  }
  return { get needsVectors() { return needsVectors(); }, rank, permitsLookup };
}
