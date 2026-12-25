import { readRecallFiles } from "./memory-recall-cache.js";
import { memorySettings } from "./memory-settings.js";
import { phraseNames } from "./memory-phrases.js";
import { structureNames } from "./memory-structure.js";
import { copyPreference, focusSubjects, generalPreference, impersonalQuestion, reportOnly } from "./memory-relevance.js";
import { frameMatch, openFrame } from "./memory-nli.js";
import { compareClaims, parseClaim } from "./memory-claims.js";
import { projectTagTitle, templateApplies } from "./memory-templates.js";
import { capacityVictim, lifecycle } from "./memory-lifecycle.js";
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
      supported_at AS "supportedAt",previous_hash AS "previousHash",deadline<=now() AS expired,
      previous_hash IS NOT NULL AND undo_until>now() AS "canUndo", source_run AS "sourceRun", project_id AS "projectId", updated_at AS "updatedAt"
    FROM p3_memories WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2
    ${visibleOnly ? "AND " + visibleMemory : ""}
    ORDER BY updated_at DESC, id`, [workspace, projectId]);
  const dir = await memoryDirectory(workspace, projectId);
  const items = [];
  // Bound open files per scope while preserving the database ranking.
  for (let i = 0; i < rows.length; i += 4) {
    items.push(...await Promise.all(rows.slice(i, i + 4).map((row) => readMemoryFile(dir, row))));
  }
  return { dir, items };
}

export async function listMemories(workspace, projectId = null) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, [projectId]);
}

export async function recallScope(workspace, projectId) {
  if (databaseScope()?.workspaceId !== workspace) throw new RequestError("notFound", 404);
  return readScopes(workspace, projectId === null ? [null] : [projectId, null], true);
}

// Limit a single workspace's burst of new connections in the 16-client
// pool. Waiting consumes the same foreground budget as the transaction.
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

// Use one scoped transaction for settings and live pointers. No shared
// queries or cached permissions, including when file I/O is coalesced.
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
      SELECT id, kind, revision, locked, hash, project_id AS "projectId"
      FROM p3_memories WHERE workspace_id=$1 AND (project_id IS NULL OR project_id=$2) AND ${visibleMemory}
      ORDER BY updated_at DESC, id`, [workspace, projectId]);
    check();
    const scopes = projectId === null ? [null] : [projectId, null];
    const groups = await Promise.all(scopes.map(async scope => {
      const pointers = rows.filter(row => row.projectId === scope);
      if (!pointers.length) return [];
      const dir = await memoryDirectory(workspace, scope, { create: false });
      check();
      return readRecallFiles(dir, pointers, settings.version, deadline);
    }));
    // Each run can edit its own array. Project entries win equal scores.
    const items = groups.flat();
    return { items, settings };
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

async function reconcile(workspace, projectId) {
  await transaction(database(), async (client) => {
    await lockStorage(client, workspace);
    const { dir, items } = await scopeFiles(client, workspace, projectId);
    await reconcileFiles(dir, items);
  });
}

async function archive(client, dir, old) {
  const entry = { ...old, revision: old.revision + 1, stage: "archived" };
  const raw = memoryDocument(entry);
  await publishFile(join(dir, "archive"), entryName(entry), raw);
  await client.query(`UPDATE p3_memories SET stage='archived',deadline=now()+interval '90 days',
    revision=$2,hash=$3,previous_hash=NULL,undo_until=NULL,updated_at=now() WHERE id=$1`,
  [old.id, entry.revision, digest(raw)]);
  old.stage = "archived";
}

async function changeMemory(workspace, id, input, action, authorize, learned = null) {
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
      await archive(client, dir, old);
      return { ok: true };
    }
    let value = input;
    if (action === "restore") value = { ...old, locked: true };
    if (action === "undo") {
      if (!old.canUndo) throw new RequestError("memoryConflict", 409);
      const previous = await readMemoryFile(dir, { id, revision: old.revision - 1, hash: old.previousHash });
      value = { ...previous, locked: true };
    }
    let life = null;
    if (learned) {
      if (old && (!old.sourceRun || old.locked || old.expired)) return null;
      const same = old?.content === input.content;
      const ids = [...new Set([...learned.runs, ...(same ? old.evidence : [])])];
      const { rows } = await client.query(`SELECT r.id,r.created_at,r.session_id FROM p1_runs r
        JOIN p1_sessions s ON s.id=r.session_id WHERE r.workspace_id=$1 AND r.id=ANY($2)
        AND s.project_id IS NOT DISTINCT FROM $3 AND r.status='completed' AND NOT s.temporary
        AND NOT EXISTS(SELECT FROM p2_runs a WHERE a.execution_id=r.id)`, [workspace, ids, projectId]);
      if (rows.length !== ids.length) return null;
      const explicit = new Set([...learned.explicitRuns, ...(same ? old.explicitEvidence : [])]);
      for (const row of rows) row.explicit = explicit.has(row.id);
      life = lifecycle(input.kind, rows, same ? old : null);
      if (!life) return null;
      if (same) {
        await client.query(`UPDATE p3_memories SET stage=$2,standing=$3,deadline=$4,
          evidence=$5,supported_at=$6,source_run=$7,explicit_evidence=$8 WHERE id=$1`,
        [id, life.stage, life.standing, life.deadline, life.evidence, life.supportedAt, life.sourceRun, life.explicitEvidence]);
        return { ok: true };
      }
      if (old && (!learned.explicit || life.supportedAt <= old.supportedAt)) return null;
      if (!old) {
        const victim = capacityVictim(items, projectId);
        if (victim === null) return null;
        if (victim) await archive(client, dir, victim);
      }
    }
    const item = { ...validateMemory(value), projectId, id: id || randomUUID(), revision: (old?.revision ?? 0) + 1 };
    const raw = memoryDocument(item);
    const entries = join(dir, "entries");
    const next = [item, ...items.filter((m) => m.id !== id)];
    const retain = Boolean(old && learned);
    const growth = Buffer.byteLength(raw) + Buffer.byteLength(memoryIndex(next)) -
      await fileSize(join(dir, "MEMORY.md")) -
      (old && !retain ? await fileSize(join(dir, memoryFolder(old), entryName(old))) : 0);
    await allowGrowth(workspace, limit, growth);
    await publishFile(entries, entryName(item), raw);
    const params = [workspace, item.id, item.kind, item.locked, digest(raw), item.revision, life?.sourceRun ?? null];
    const { rows: [saved] } = await client.query(id ? `
      UPDATE p3_memories SET source_run=$7, kind=$3, locked=$4, hash=$5, revision=$6, updated_at=clock_timestamp(),
        previous_hash=CASE WHEN $8 THEN hash END, undo_until=CASE WHEN $8 THEN now()+interval '30 days' END,
        stage='long',deadline=NULL,standing=false,evidence='{}',explicit_evidence='{}',supported_at=NULL
      WHERE workspace_id=$1 AND id=$2 RETURNING updated_at AS "updatedAt"` : `
      INSERT INTO p3_memories(workspace_id,id,kind,locked,hash,revision,source_run,project_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING updated_at AS "updatedAt"`,
    [...params, id ? retain : projectId]);
    if (!saved) throw new RequestError("memoryConflict", 409);
    if (life) await client.query(`UPDATE p3_memories SET stage=$2,standing=$3,deadline=$4,
      evidence=$5,supported_at=$6,explicit_evidence=$7 WHERE id=$1`,
    [item.id, life.stage, life.standing, life.deadline, life.evidence, life.supportedAt, life.explicitEvidence]);
    return { ...item, ...saved, stage: life?.stage ?? "long" };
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
    for (const old of items) if (old.expired && old.stage !== "archived") await archive(client, dir, old);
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
    await client.query("DELETE FROM p3_memories WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2", [workspace, project]);
  });
  if (input.action === "clear") await reconcile(workspace, project);
  return { ok: true };
}

export const saveLearnedMemory = (workspace, input, authorize) =>
  changeMemory(workspace, input.id ?? null, { ...input, locked: false }, "learn", authorize, input);
export const saveMemory = (workspace, id, input, authorize) => changeMemory(workspace, id, input, "save", authorize);
export const deleteMemory = (workspace, id, input) => changeMemory(workspace, id, input, "forget");
export function manageMemory(workspace, id, input) {
  if (!["archive", "restore", "undo"].includes(input?.action)) throw new RequestError("invalidMemory", 400);
  return changeMemory(workspace, id, input, input.action);
}

// Query expansion is local. These are retrieval hints, never evidence of
// equivalent statements for merging or overwriting a note.
const materials = ["材料", "面料", "材质"];
const relatedTerms = [
  ["值班", "轮班", "排班", "轮值", "on-call", "oncall"],
  ["工单", "缺陷", "故障单", "问题登记", "问题跟踪", "bug", "issue", "ticket"],
  ["发布流程", "出包", "发版", "分支管理", "gitflow", "release"],
  ["截止日期", "到期日", "最后期限", "deadline"],
  ["周报", "每周汇报", "周总结", "weekly report"],
  ["时区", "北京时间", "东八区", "timezone"],
  ["报销", "费用申报", "expense"],
  ["备份", "灾备", "backup"],
  ["回答风格", "回复风格", "行文风格", "答复风格"],
  materials,
];

// Common verbs, units and bare numbers are poor evidence for a topic.
// Keep explicit short keyword searches intact. Apply the stricter filter
// to automatic context only, so an exact tool lookup still works.
const genericTerms = new Set(("以后 今后 请记 记住 我的 约定 通常 一般 喜欢 偏好 默认 固定 " +
  "什么 怎么 如何 之前 之后 哪些 必须 一定 定要 务必 禁止 不得 要求 尽量 首选 优先 " +
  "采用 使用 选用 选择 统一 全部 显示 格式 设置 设为 输出 文件 时间 分钟 小时 " +
  "失败 成功 处理 规则 方法 方式 顺序 至少 最多 国内 国际 年度 月度 存成 保存 " +
  "应该 可以 需要 进行 这个 那个 还是 不是 请问 单位 作为 个人 一律").split(" "));

function lexicalScores(items, topic, preferences) {
  const normalize = (s) => s.normalize("NFKC").toLowerCase();
  const query = normalize(topic.trim());
  const words = new Set(query.match(/[a-z0-9_]+/g));
  for (const match of query.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(match[1]);
  // A generic preference verb alone does not make an unrelated object relevant.
  if (query.length > 2) {
    for (const word of ["喜欢", "偏好", "一般", "通常", "默认", "什么", "之前", "以后", "我的", "约定"]) words.delete(word);
  }
  if (preferences && query.length > 2) {
    for (const word of words) {
      if (genericTerms.has(word) || /^[0-9]+$/u.test(word)) words.delete(word);
    }
  }
  const aliases = relatedTerms.filter((group) => group.some((term) => query.includes(term)));
  return items.map((item) => {
    const title = normalize(item.title);
    const body = normalize(item.summary + " " + item.content);
    let score = preferences && generalPreference(item) ? 1 : 0;
    const subjects = [title];
    for (const group of aliases) {
      if (preferences && group === materials) continue;
      if (group.some((term) => title.includes(term))) {
        score += 8;
        // A longer title may receive a lexical hint, but only a complete
        // subject can compete as an alias when another note matches exactly.
        if (preferences && group.includes(title)) subjects.push(...group);
      } else if (group.some((term) => body.includes(term))) score += 3;
    }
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
    // For automatic injection a lone body bigram across unrelated words
    // needs corroboration. Keep the title, explicit queries and aliases.
    if (!preferences || score || matches > 1 || query.length <= 2 || exactWord) score += matches;
    return { item, score, subjects };
  });
}

function subjectNames(claim, frame) {
  if (frame) return [...frame.names];
  if (!claim?.structured) return [];
  return claim.names ?? claim.topics.map(t => t.slice(0, -claim.attribute.length));
}

// A scope mismatch is a veto only for the same named object. Never
// infer equivalence from these pairs, or choose when both are requested.
const scopes = [["室内","室外"],["工作日","周末"],["线上","线下"],["国内","国际"],["本地","云端"]];
export function outsideScope(query, item) {
  const text = item.content.replace(/^(?:以后|今后|默认)/u, "");
  for (const pair of scopes) {
    const own = pair.find(word => text.startsWith(word));
    if (!own || query.includes(own)) continue;
    const other = pair.find(word => word !== own);
    const name = item.title.startsWith(own) ? item.title.slice(own.length) : item.title;
    if (name.length >= 2 && text.startsWith(own + name) && query.includes(other + name)) return true;
  }
  return false;
}

// A question may mention a known subject alias without stating its value.
// Preserve event direction on follow-ups. A title is not proof of a vote.
export function subjectHint(query, claim, frame) {
  if (!query || (!claim?.structured && !frame)) return 0;
  const names = subjectNames(claim, frame);
  if (!names.some(n => n.length >= 2 && query.includes(n))) return 0;
  // Only disambiguate comparable positive requirements. Keep both when
  // the question is asking about the distinction itself.
  const hard = /硬性|硬要求|(?<!非)(?:强制|必须)|务必|一定要/u.test(query);
  const soft = /尽量|最好|软性|建议|非强制|非必须/u.test(query);
  const strength = frame?.modal ?? claim.strength;
  if (hard !== soft && ["必须","尽量","最好"].includes(strength) &&
      hard !== (strength === "必须")) return -1;
  if (frame) return 1;
  if (claim.attribute === "输出流") {
    const failed = /失败|出错|报错/u.test(query);
    const success = query.includes("成功");
    if (failed !== success && !claim.value.startsWith(failed ? "失败" : "成功")) return -1;
  }
  if (claim.attribute === "重量") {
    const lower = /下限|至少|最低|最轻|重于|超过/u.test(query) && !/不超过/u.test(query);
    const upper = /上限|至多|最多|最高|最重|轻于|低于|不超过/u.test(query);
    if (lower !== upper && lower !== /^(?:高于|至少)/u.test(claim.value)) return -1;
  } else if (/^(?:至少|最多)\d/u.test(claim.value)) {
    const lower = /最少|至少|最低|最短|下限/u.test(query);
    const upper = /最多|至多|最高|最长|上限/u.test(query);
    if (lower !== upper && !claim.value.startsWith(lower ? "至少" : "最多")) return -1;
  }
  if (["照明", "动作顺序", "复核人数"].includes(claim.attribute)) {
    const phase = names.map(n => query.split(n)[1]?.match(/^之?(前|后)/u)?.[1]).find(Boolean);
    if (phase && !claim.value.startsWith(phase)) return -1;
  }
  return 1;
}

// Only immutable, verified foreground snapshots can share parsed fields.
// Weak keys disappear with their document, and never include a user query.
const profiles = new WeakMap();
function profile(item) {
  const prior = profiles.get(item);
  if (prior) return prior;
  const claim = parseClaim(item.content);
  const frame = !claim && openFrame(item.content);
  const names = subjectNames(claim, frame);
  const aliases = !claim && !frame ? [...(structureNames(item.title) ?? []), ...phraseNames(item.title)] : [];
  const parsed = { claim, frame, names, aliases };
  if (Object.isFrozen(item)) profiles.set(item, parsed);
  return parsed;
}

export function searchMemories(items, topic, preferences = false, vectors) {
  return searchPlan(items, topic, preferences, vectors?.size).rank(vectors);
}

const vectorBoost = similarity => Math.max(0, similarity - 0.55) * 24;

// Only bind explicit labels. Shared attributes ("营业时间") alone do not identify a store.
// Keep unlabeled rules and comparisons, and never use this heuristic to merge stored notes.
function entityLabels(text) {
  const names = text.normalize("NFKC").toLowerCase();
  return [...names.matchAll(/(?<![a-z0-9])(?:[甲乙丙丁戊己庚辛壬癸]|[a-z]|\d+号)(?:门店|分店|店|项目|客户)|(?:门店|项目|客户)(?:[甲乙丙丁戊己庚辛壬癸]|[a-z](?![a-z0-9]))/gu)]
    .map(m => m[0]);
}

export function searchPlan(items, topic, preferences = true, withVectors = false) {
  const labels = new Set(entityLabels(topic));
  const subjects = new Map();
  if (labels.size) for (const item of items) {
    const names = entityLabels(item.title);
    if (names.length === 1) subjects.set(item, names[0]);
  }
  // Tool queries stay scoped to the original task even for parsed statements.
  const report = preferences && reportOnly(topic);
  function applicable(item) {
    if (subjects.has(item) && !labels.has(subjects.get(item))) return false;
    if (report && copyPreference(item)) return false;
    if (item.title === projectTagTitle && item.content.startsWith("仅在"))
      return !!item.projectId && topic.includes("出租") && topic.includes("需求卡");
    return !/「|配图|照片/u.test(item.content) || templateApplies(profile(item).claim, topic);
  }
  // A definition or arithmetic conversion may explicitly mention a saved
  // subject. Only carry general response preferences into impersonal questions.
  // Direct searches and requests to use a personal/project rule bypass this.
  if (preferences && impersonalQuestion(topic)) {
    return { needsVectors: false, rank: () => items.filter(generalPreference), permitsLookup: applicable };
  }
  const ranked = lexicalScores(preferences ? items.filter(applicable) : items, topic, preferences);
  const parsed = (preferences || withVectors) && parseClaim(topic);
  const statement = preferences && !parsed && openFrame(topic);
  for (const row of ranked) {
    if (preferences && !parsed) {
      const { claim: old, frame, names, aliases } = profile(row.item);
      row.subjects.push(...names);
      if (subjects.has(row.item)) row.subjects.push(subjects.get(row.item));
      // An unparseable body can still have an exact, known title. Limit
      // title expansion to retrieval, without granting any vote or update.
      if (!old && !frame && !statement) {
        const title = row.item.title;
        row.subjects.push(...aliases);
        if (aliases.some(n => n !== title && n.length >= 2 && topic.includes(n))) row.score += 6;
      }
      const match = frameMatch(statement, frame);
      const hint = match || subjectHint(topic, old, frame);
      if ((hint < 0 || outsideScope(topic, row.item)) && !generalPreference(row.item)) {
        row.score = 0;
        row.veto = true;
        continue;
      }
      if (hint > 0) row.score += match ? 24 : 6;
    }
    if (parsed) {
      const match = compareClaims(parsed, parseClaim(row.item.content));
      if (match === "equivalent") row.score += 24;
      else if (match !== "unknown") {
        // A fully identified statement about another subject cannot win
        // on shared units, action words, or a high dense score.
        if (preferences && !generalPreference(row.item)) row.score = 0;
        row.veto = true;
        continue;
      }
    }
  }
  const relevant = preferences && !parsed && !statement ? focusSubjects(ranked, topic) : ranked;
  const descending = (a,b) => b.score - a.score;
  // A vector score is bounded by 1. Skip inference only when no new note
  // can enter and even the maximum bonus cannot change the order.
  function needsVectors() {
    if (relevant.some(row => !row.veto && !row.score)) return true;
    const ordered = relevant.filter(row => row.score).sort(descending);
    return ordered.some((row,i) => i > 0 && !row.veto &&
      ordered[i-1].score - row.score <= vectorBoost(1));
  }
  function rank(vectors) {
    if (!vectors?.size) return relevant.filter(row => row.score > 0).sort(descending).map(row => row.item);
    // Use the full distribution for the confidence margin even if a
    // competing item has been excluded by a subject or modality veto.
    const [best, second = 0] = [...vectors.values()].sort((a,b) => b-a);
    return relevant.map(row => {
      const similarity = vectors.get(row.item.id);
      if (row.veto || similarity == null) return row;
      const clear = similarity === best && best >= (vectors.size === 1 ? 0.75 : 0.68) && best - second >= 0.06;
      return row.score || clear ? {item:row.item,score:row.score + vectorBoost(similarity)} : row;
    }).filter(row => row.score > 0).sort(descending).map(row => row.item);
  }
  // A broad model-generated keyword must not undo an explicit subject
  // selection. Leave open questions and management searches unrestricted.
  const focused = relevant.length < ranked.length || relevant.some(row => row.veto);
  const focusedIds = focused && preferences && !parsed && !statement
    ? new Set(relevant.filter(row => !row.veto).map(row => row.item.id)) : null;
  // A user may explicitly look up a shorter title inside a longer one.
  // Permit only the exact name or ID, never revive an incompatible condition.
  const nested = focusedIds && new Set(ranked.filter(({item, veto}) =>
    !veto && !focusedIds.has(item.id) && item.title.length >= 2 && topic.includes(item.title)
  ).map(row => row.item.id));
  function permitsLookup(item, args) {
    if (!applicable(item)) return false;
    return !focusedIds || focusedIds.has(item.id) ||
      (nested.has(item.id) && (args.query === item.title || args.id === item.id));
  }
  return { get needsVectors() { return needsVectors(); }, rank, permitsLookup };
}
