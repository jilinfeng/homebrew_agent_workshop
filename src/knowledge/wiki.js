import { createHash } from "node:crypto";
import { database, transaction } from "../database/client.js";
import { memoryEndpoint } from "../capabilities/memory-settings.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { requireModel, runtimeConfig, workbenchModelOptions } from "../config/runtime.js";
import { allowGrowth, lockStorage } from "../resources/storage.js";
import { RequestError, uuid } from "../workbench/request.js";
import { collection, unavailable, indexEnabled } from "./catalog.js";
import { readVersion } from "./query.js";
import { terms } from "./index.js";

export const wikiEnabled = () => indexEnabled() && process.env.W7_WIKI !== "off";
export const assisted = () => wikiEnabled() && process.env.W7_WIKI_HINTS !== "off";
const invalid = () => new RequestError("invalidKnowledge", 400);
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const template = 1;

// Group by relative directory, then by a stable title prefix at the library root.
// Limit each topic to five sources. A document belongs to exactly one group.
export async function topics(db, c, model) {
  const { rows } = await db.query(
    `SELECT collection_id,id AS document_id,revision_id,path,title,updated_at
    FROM kb_documents WHERE workspace_id=$1 AND collection_id=$2 AND state IN ('ready','partial') ORDER BY path`,
    [c.workspace_id, c.id]
  );
  const groups = new Map();
  for (const d of rows) {
    const path = d.path.slice(c.directory ? c.directory.length + 1 : 0);
    const label = path.includes("/")
      ? path.slice(0, path.lastIndexOf("/"))
      : d.title.replace(/\.[^.]+$/u, "").split(/[·：:_—-]/u)[0] || path;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(d);
  }
  const result = [];
  for (const [label, items] of groups)
    for (let start = 0; start < items.length; start += 5) {
      const docs = items.slice(start, start + 5);
      const topic = digest([label, start]);
      const fingerprint = digest([template, topic, model, memoryEndpoint(model), docs.map((d) => d.revision_id)]);
      result.push({ topic, fingerprint, docs });
    }
  return result;
}

export function applyCorrection(row) {
  const blocked = new Set((row.blocked ?? []).map((k) => k.normalize("NFKC").toLowerCase()));
  return {
    ...row,
    content: {
      ...row.content,
      aliases: row.content.aliases.filter((a) => !blocked.has(a.normalize("NFKC").toLowerCase())),
    },
  };
}

async function pages(workspace, ids, forHints = false) {
  const { rows } = await database().query(
    `SELECT p.*,a.note,a.blocked,a.annotation_id,w.consent FROM kb_pages p
   JOIN kb_wiki w USING(workspace_id,collection_id)
   LEFT JOIN kb_annotations a ON a.workspace_id=p.workspace_id AND a.collection_id=p.collection_id
     AND a.source_ids=ARRAY(SELECT (d->>'document_id')::uuid FROM jsonb_array_elements(p.docs) d ORDER BY 1)
   WHERE p.workspace_id=$1 AND p.collection_id=ANY($2) AND (NOT $3 OR (w.enabled AND w.assist))
   ORDER BY p.updated_at DESC`,
    [workspace, ids, forHints]
  );
  return rows.map(applyCorrection);
}
async function current(workspace, page) {
  try {
    for (const ref of page.docs) await readVersion(workspace, ref);
    return true;
  } catch (e) {
    if (e.status === 404) return false;
    throw e;
  }
}

export async function wikiHints(workspace, ids, query, weak) {
  if (!assisted() || (!weak && !/比较|区别|差异|沿革|历史|例外|简称|对比|compare|[A-Z]{2}/u.test(query))) return [];
  const words = new Set(terms(query));
  const ranked = (await pages(workspace, ids, true))
    .map((p) => {
      const keys = [p.content.title, ...p.content.aliases];
      const score = terms(keys.join(" ")).reduce((n, t) => n + Number(words.has(t)), 0);
      return { p, score };
    })
    .filter((x) => x.score)
    .sort((a, b) => b.score - a.score);
  const result = [];
  for (const { p } of ranked.slice(0, 5)) {
    if (!(await current(workspace, p))) continue;
    result.push({
      version: p.version,
      consent: p.consent,
      docs: p.docs,
      hint: {
        title: p.content.title,
        aliases: p.content.aliases.slice(0, 4),
        documents: p.docs.map((d) => d.document_id),
      },
    });
    if (result.length === 2) break;
  }
  return result;
}

export async function wikiStatus(workspace, id) {
  const c = await collection(workspace, id);
  if (!c.enabled) throw unavailable();
  const db = database();
  const {
    rows: [state],
  } = await db.query(
    `SELECT enabled,model,zone,assist,endpoint,due,last_success,error,pending,oldest,last_audit,audit,
   (lease IS NOT NULL AND expires>now()) AS running,active_key IS NOT NULL AS uncertain,
   workbench_scope.wiki_month(collection_id) AS tokens FROM kb_wiki WHERE workspace_id=$1 AND collection_id=$2`,
    [workspace, id]
  );
  const options = await workbenchModelOptions(await runtimeConfig(db));
  const models = options.models
    .filter((m) => m.configured)
    .map(({ id }) => {
      const profile = modelProfile(id);
      return { id, model: profile.id, origin: new URL(profile.baseUrl).origin, endpoint: memoryEndpoint(id) };
    });
  const output = [];
  if (state)
    for (const page of await pages(workspace, [id])) {
      if (await current(workspace, page)) output.push(page);
    }
  const { rows: detached } = await db.query(
    `SELECT annotation_id,note,blocked FROM kb_annotations WHERE workspace_id=$1 AND collection_id=$2
     AND NOT (annotation_id=ANY($3::uuid[])) ORDER BY annotation_id`,
    [workspace,id,output.map((page) => page.annotation_id).filter(Boolean)]
  );
  const groups = await topics(db, c, state?.model ?? "glm");
  const pending = groups.filter((g) => !output.some((p) => p.fingerprint === g.fingerprint));
  return {
    state,
    models,
    pages: output, detached,
    available: wikiEnabled(),
    canAssist: assisted(),
    total: groups.length,
    remaining: pending.length,
    documents: pending.reduce((n, g) => n + g.docs.length, 0),
  };
}

export async function editWiki(workspace, id, input) {
  return transaction(database(), async (db) => {
    const limit = input.op === "correct" ? await lockStorage(db, workspace) : null;
    const c = await collection(workspace, id, db, true);
    if (!c.enabled) throw unavailable();
    const {
      rows: [prior],
    } = await db.query("SELECT * FROM kb_wiki WHERE collection_id=$1 FOR UPDATE", [id]);
    const { op, model, zone, endpoint, topic } = input;
    if (op === "pause") {
      await db.query(
        "UPDATE kb_wiki SET enabled=false,consent=gen_random_uuid(),lease=NULL,expires=NULL WHERE collection_id=$1",
        [id]
      );
      return { ok: true };
    }
    if (op === "dismiss") {
      if (!uuid.test(input.annotationId)) throw invalid();
      const { rowCount } = await db.query(
        `DELETE FROM kb_annotations a WHERE workspace_id=$1 AND collection_id=$2 AND annotation_id=$3
          AND NOT EXISTS (SELECT FROM kb_pages p WHERE p.collection_id=a.collection_id
            AND a.source_ids=ARRAY(SELECT (d->>'document_id')::uuid FROM jsonb_array_elements(p.docs) d ORDER BY 1))`,
        [workspace, id, input.annotationId]
      );
      if (!rowCount) throw unavailable();
      return { ok: true };
    }
    if (!wikiEnabled()) throw unavailable();
    if (op === "enable") {
      requireModel(await runtimeConfig(db), model);
      if (
        endpoint !== memoryEndpoint(model) ||
        typeof zone !== "string" ||
        !zone ||
        zone.length > 100 ||
        !(await db.query("SELECT FROM pg_timezone_names WHERE name=$1", [zone])).rowCount
      )
        throw invalid();
      const {
        rows: [{ bindings }],
      } = await db.query("SELECT workbench_scope.model_binding_status() AS bindings");
      if (!bindings[model]) throw unavailable();
      await db.query(
        `INSERT INTO kb_wiki(workspace_id,collection_id,enabled,model,zone,endpoint,assist)
       VALUES($1,$2,true,$3,$4,$5,$6) ON CONFLICT(collection_id) DO UPDATE SET enabled=true,model=$3,zone=$4,
       endpoint=$5,assist=$6,consent=gen_random_uuid(),due=now(),lease=NULL,expires=NULL,
       error=CASE WHEN kb_wiki.active_key IS NULL THEN NULL ELSE 'unknown' END`,
        [workspace, id, model, zone, endpoint, assisted() && input.assist === true]
      );
    } else if (op === "refresh" || op === "ack") {
      if (!prior?.enabled || (prior.lease && new Date(prior.expires) > new Date())) throw invalid();
      if (prior.active_key && op !== "ack") throw invalid();
      await db.query("UPDATE kb_wiki SET due=now(),active_key=NULL,error=NULL,attempts=0 WHERE collection_id=$1", [
        id,
      ]);
    } else if (["correct", "withdraw"].includes(op)) {
      if (typeof topic !== "string" || !/^[a-f0-9]{64}$/u.test(topic)) throw invalid();
      const {
        rows: [page],
      } = await db.query("SELECT version,docs FROM kb_pages WHERE collection_id=$1 AND topic=$2", [id, topic]);
      if (!page || page.version !== input.version) throw unavailable();
      if (op === "withdraw") {
        await db.query("DELETE FROM kb_pages WHERE collection_id=$1 AND topic=$2", [id, topic]);
        await db.query("UPDATE kb_wiki SET due=now() WHERE collection_id=$1", [id]);
      } else {
        const { note, blocked } = input;
        if (
          typeof note !== "string" ||
          note.length > 2000 ||
          !Array.isArray(blocked) ||
          blocked.length > 30 ||
          blocked.some((b) => typeof b !== "string" || b.length > 80)
        )
          throw invalid();
        const sources = page.docs.map((d) => d.document_id).sort();
        const bytes = Buffer.byteLength(JSON.stringify([note, blocked, sources]));
        const {
          rows: [old],
        } = await db.query("SELECT bytes FROM kb_annotations WHERE collection_id=$1 AND source_ids=$2", [id, sources]);
        await allowGrowth(workspace, limit, bytes - (old?.bytes ?? 0));
        await db.query(
          `INSERT INTO kb_annotations(workspace_id,collection_id,topic,note,blocked,bytes,source_ids)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT(workspace_id,collection_id,source_ids) DO UPDATE
         SET topic=$3,note=$4,blocked=$5,bytes=$6,annotation_id=gen_random_uuid()`,
          [workspace, id, topic, note, blocked, bytes, sources]
        );
        await db.query("UPDATE kb_wiki SET consent=gen_random_uuid() WHERE collection_id=$1", [id]);
      }
    } else throw invalid();
    return { ok: true };
  });
}
