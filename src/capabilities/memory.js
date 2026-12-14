import { frameMatch, openFrame } from "./memory-nli.js";
import { compareClaims, parseClaim } from "./memory-claims.js";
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
  ["材料", "面料", "材质"],
];
const generalPreference = /回复语言|回答语言|语言偏好|输出格式|回答风格|回复风格|答复风格|称呼|语言习惯|^(?:language|response style|format|output format)$/iu;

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
    let score = preferences && item.kind === "preference" && generalPreference.test(title) ? 1 : 0;
    for (const group of aliases) {
      if (group.some((term) => title.includes(term))) score += 8;
      else if (group.some((term) => body.includes(term))) score += 3;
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
    return { item, score };
  });
}

// A question may mention a known subject alias without stating its value.
// Preserve event direction on follow-ups. A title is not proof of a vote.
export function subjectHint(query, claim, frame) {
  if (!query || (!claim?.structured && !frame)) return 0;
  const names = frame ? [...frame.names] : claim.names ?? claim.topics.map(t => t.slice(0, -claim.attribute.length));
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
  if (/^(?:至少|最多)\d/u.test(claim.value)) {
    const lower = /最少|至少|最低|最短|下限/u.test(query);
    const upper = /最多|至多|最高|最长|上限/u.test(query);
    if (lower !== upper && !claim.value.startsWith(lower ? "至少" : "最多")) return -1;
  }
  if (["照明", "动作顺序"].includes(claim.attribute)) {
    const phase = names.map(n => query.split(n)[1]?.match(/^之?(前|后)/u)?.[1]).find(Boolean);
    if (phase && !claim.value.startsWith(phase)) return -1;
  }
  return 1;
}

function impersonalQuestion(topic) {
  const text = topic.trim().replace(/^请?(?:帮我|帮忙)?/u, "");
  // Explicit ownership, history, and task constraints outrank generic wording.
  if (/我|咱|之前|上次|记得|偏好|习惯|默认|约定|记忆|项目|本库|团队|按原|以前|规则|惯例|以后|今后|当初|配置|设置|定的|规定|上回|记住|原来|平时|通常|要求/u.test(text))
    return false;
  // In an assignment question the preposition 为 and the interrogative
  // 什么 are separate words. Do not suppress retrieval as a causal question.
  if (/(?:设定|设置|设|定|改|替换|导出|保存|另存|存|转换|输出|选择|选|显示|标记|命名|指定|统一)为什么/u.test(text)) return false;
  // General effects and comparisons can mention the exact name of a
  // preference. Explicit requests about a saved rule were handled above.
  if (/有(?:何|什么|哪些)(?:影响|作用|利弊|风险|好处|坏处|意义|优缺点)|(?:会|能|是否|如何|怎样)(?:对.+产生)?影响|(?:影响|作用|利弊|优缺点)(?:是|有)(?:什么|哪些)|会导致|有什么区别|有何区别/u.test(text)) return true;
  if (/是谁(?:发明|发现|提出)|有(?:什么|哪些)用(?:途)?[?？。]?$|(?:是)?(?:怎样|如何).+的[?？。]?$|(?:工作|基本|实现|运行)原理|(?:怎样|如何)(?:辨别|区分|判断|鉴别)|(?:发明|发展)史/u.test(text)) return true;
  return /^(?:介绍一下|科普|解释一下|解释什么是|什么是|普通人|一般人|成年人)|换算(?:成|为)|等于多少|为什么|一般(?:怎么|如何|需要)|(?:产区|种类|品种|成分|起源|原理|用途|区别|好处|危害)(?:有哪|是什么|在哪)/u.test(text);
}

export function searchMemories(items, topic, preferences = false, vectors) {
  // A definition or arithmetic conversion may explicitly mention a saved
  // subject. Only carry general response preferences into impersonal questions.
  // Direct searches and requests to use a personal/project rule bypass this.
  if (preferences && impersonalQuestion(topic)) {
    return items.filter(m => m.kind === "preference" && generalPreference.test(m.title));
  }
  const ranked = lexicalScores(items, topic, preferences);
  const parsed = (preferences || vectors?.size) && parseClaim(topic);
  const statement = preferences && !parsed && openFrame(topic);
  const [best, second = 0] = vectors ? [...vectors.values()].sort((a,b) => b-a) : [];
  for (const row of ranked) {
    const similarity = vectors?.get(row.item.id);
    if (preferences && !parsed) {
      const old = parseClaim(row.item.content);
      const frame = !old && openFrame(row.item.content);
      const match = frameMatch(statement, frame);
      const hint = match || subjectHint(topic, old, frame);
      if (hint < 0 && !generalPreference.test(row.item.title)) {
        row.score = 0;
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
        if (preferences && !generalPreference.test(row.item.title)) row.score = 0;
        continue;
      }
    }
    if (similarity == null) continue;
    const clear = similarity === best && best >= (vectors.size === 1 ? 0.75 : 0.68) && best - second >= 0.06;
    if (row.score || clear) row.score += Math.max(0, similarity - 0.55) * 24;
  }
  return ranked.filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).map(({ item }) => item);
}
