import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { database, rawDatabase, transaction, withDatabaseScope } from "../database/client.js";
import { requireModel, runtimeConfig } from "../config/runtime.js";
import { modelBinding } from "../agent-runtime/model-credentials.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { decryptCredential } from "./credentials.js";
import { aliasTitles, compatibleNeighbour } from "./memory-claims.js";
import { competingNote } from "./memory-nli.js";
import { conflictingTopics, reviewedActions, semanticGroups, rankedSemanticRequest, signalFor, supersedesNote, topicTitle } from "./memory-semantic.js";
import { candidate, candidateText, extractionBody, selectedEvidence } from "./memory-extraction.js";
import { maintainScope, listMemories, memoryTopic, saveLearnedMemory } from "./memory.js";
import { memorySettings, organizerModel } from "./memory-settings.js";

async function consent(client, workspace, project, version) {
  const settings = await memorySettings(workspace, client);
  if (!settings.automatic || settings.version !== version || settings.excluded.includes(project)) return false;
  const config = await runtimeConfig(client);
  requireModel(config, settings.organizer);
  return config.tools.memory_edit !== 2;
}

// A name is only corroboration. Never choose a project by name. Read the
// session's actual project again before sending and when committing a vote.
const projectProof = `CASE WHEN s.project_id IS NOT NULL AND r.prompt LIKE '%内部代号%' THEN (
  SELECT p.name FROM p5_projects p WHERE p.id=s.project_id AND p.workspace_id=r.workspace_id
    AND NOT EXISTS (SELECT FROM p5_projects other WHERE other.workspace_id=p.workspace_id
      AND other.name=p.name AND other.id<>p.id)
) END AS project_name`;

async function ready(client, project, version, ids = null, trial = null) {
  const { rows } = await client.query(`SELECT q.run_id,q.awaiting,r.prompt,r.session_id,r.created_at,${projectProof},
    q.queued <= now()-interval '24 hours' AS aged
    FROM memory_pending q JOIN p1_runs r ON r.id=q.run_id JOIN p1_sessions s ON s.id=r.session_id
    WHERE q.project_id IS NOT DISTINCT FROM $1 AND q.consent=$2 AND (q.due<=now() OR ($4::boolean AND q.initial_wait))
      AND (NOT $4 OR q.queued<=$6::timestamptz) AND ($3::uuid[] IS NULL OR q.run_id=ANY($3))
      AND r.status='completed' AND NOT s.temporary AND s.project_id IS NOT DISTINCT FROM $1
      AND greatest(s.last_finished,s.updated_at)<=now()-make_interval(secs=>$5)
      AND NOT EXISTS (SELECT FROM p1_runs active WHERE active.session_id=s.id AND active.status IN ('running','queued'))
      AND NOT EXISTS (SELECT FROM p2_runs a WHERE a.execution_id=r.id)
    ORDER BY q.awaiting,q.candidate,q.queued,q.run_id LIMIT 256`, [project, version, ids, !!trial, trial?.idle ?? 1800, trial?.requested ?? null]);
  return rows;
}

function discard(client, ids) {
  return client.query("DELETE FROM memory_pending WHERE run_id=ANY($1)", [ids]);
}

async function barriers(client) {
  const { rows } = await client.query("SELECT topic,cutoff,permanent FROM memory_blocks");
  return new Map(rows.map((row) => [row.topic, row]));
}

function forbidden(blocks, project, item, created, semantic = false) {
  if (!blocks.size) return false;
  const scope = blocks.get(memoryTopic(project, ""));
  if (scope && created <= scope.cutoff) return true;
  const title = topicTitle(item);
  const names = semantic ? aliasTitles(title, item.content, { barrier: true }) : [title];
  return names.some(name => {
    const topic = blocks.get(memoryTopic(project, name));
    return topic && (topic.permanent || !item.explicit || created <= topic.cutoff);
  });
}

function permanentlyBlocked(blocks, project, note) {
  return blocks.size && aliasTitles(note.title, note.content, { barrier: true }).some(name =>
    blocks.get(memoryTopic(project, name))?.permanent);
}

// Extend basic selection only for explicit changes to an existing field.
// Never infer a new title or send the old note to the selector.
function basicCandidate(prompt, project, notes) {
  const known = candidate(prompt, project);
  const text = known?.text ?? candidateText(prompt);
  const title = text?.match(/^(?:今后|以后)([\p{Script=Han}]{2,16})改(?:为|用)/u)?.[1];
  if (!title || (known && known.title !== title)) return known;
  const old = notes.find(n => n.title === title);
  if (!old || known?.content === old.content) return known;
  if (supersedesNote(text, old, project))
    return { title, text, content: text, kind: old.kind, explicit: true };
}

export async function prepareBasic(db, project, rows, notes, blocked, apply, model, profile) {
  const skip = [];
  const groups = new Map();
  for (const row of rows) {
    const item = basicCandidate(row.prompt, project, notes);
    const topic = item && memoryTopic(project, item.title);
    const matches = item ? notes.filter((m) => memoryTopic(project, m.title) === topic) : [];
    const old = matches[0];
    if (!item || forbidden(blocked, project, item, row.created_at) || matches.length > 1 ||
        (old && (!old.sourceRun || old.locked || old.stage === "archived" || old.expired)) ||
        (!old && notes.some((m) => m.content === item.content))) {
      skip.push(row.run_id);
      continue;
    }
    const group = groups.get(topic) ?? [];
    group.push({ ...item, id: old?.id, revision: old?.revision, same: old?.content === item.content,
      run: row.run_id, session: row.session_id, aged: row.aged });
    groups.set(topic, group);
  }
  const entries = [];
  const sessions = new Set();
  for (const group of groups.values()) {
    // No last-writer-wins for conflicting user statements.
    if (new Set(group.map((m) => m.content)).size > 1) {
      skip.push(...group.map((m) => m.run));
      continue;
    }
    const entry = group.find((m) => m.explicit) ?? group[0];
    entry.explicitRuns = group.filter((m) => m.explicit).map((m) => m.run);
    entry.runs = group.map((m) => m.run);
    if (entry.same) {
      // Already validated content needs no inference to record a new supporting session.
      await apply(entry);
      skip.push(...entry.runs);
      continue;
    }
    if (entry.id && !entry.explicit) {
      skip.push(...entry.runs);
      continue;
    }
    if (!entry.explicit) {
      await db.query("UPDATE memory_pending SET candidate=true WHERE run_id=ANY($1) AND NOT candidate", [entry.runs]);
      if (new Set(group.map((m) => m.session)).size < 2) {
        // Repetitions in one session must not crowd out new signals.
        skip.push(...entry.runs.slice(1));
        continue;
      }
    }
    if (sessions.size >= 6 && !sessions.has(entry.session)) continue;
    sessions.add(entry.session);
    entries.push(entry);
  }
  if (skip.length) await discard(db, skip);
  const signals = entries.reduce((count, entry) => count + entry.runs.length, 0);
  if (!entries.length || (!entries.some((e) => e.explicit || e.aged) && signals < 4)) return;
  entries.sort((a, b) => Number(b.explicit) - Number(a.explicit));
  // Keep a single response sufficient to cover the entire batch.
  const batch = entries.slice(0, 5);
  let body = extractionBody(model, profile.id, batch);
  while (batch.length && Buffer.byteLength(body) > 6000) {
    batch.pop();
    body = extractionBody(model, profile.id, batch);
  }
  if (!batch.length) return;
  return { batch, body };
}

export async function prepareSemantic(db, project, rows, notes, blocked, apply, model, profile, scope) {
  const entries = [];
  const retained = new Set();
  const items = semanticGroups(rows, project).filter((item) => {
    item.sources = item.sources.filter((r) => !forbidden(blocked, project, item, r.created_at, true));
    return item.sources.length;
  });
  const conflicts = conflictingTopics(items);
  for (const item of items) {
    // Include exact repeats in conflict detection before reinforcing anything.
    if (aliasTitles(topicTitle(item), item.content).some(name =>
      conflicts.has(name.normalize("NFKC").trim().toLowerCase()))) continue;
    const sessions = new Map();
    for (const source of item.sources) {
      const prior = sessions.get(source.session_id);
      if (!prior || prior.created_at > source.created_at) sessions.set(source.session_id, source);
    }
    item.sources = [...sessions.values()];
    item.runs = item.sources.map((r) => r.run_id);
    const exact = notes.find((m) => m.content === item.content);
    if (exact) {
      if (exact.sourceRun && !exact.locked && !exact.expired && exact.stage !== "archived") {
        await apply({ ...item, title: exact.title, kind: exact.kind, id: exact.id, revision: exact.revision,
          explicitRuns: item.explicit ? item.runs : [] });
      }
      continue;
    }
    entries.push(item);
    for (const id of item.runs) retained.add(id);
  }
  const skip = rows.filter((r) => !retained.has(r.run_id));
  if (skip.length) await discard(db, skip.map((r) => r.run_id));
  if (!entries.length || !entries.some((m) => m.sources.some((r) => !r.awaiting))) return;
  const weak = entries.filter((m) => !m.explicit).flatMap((m) => m.runs);
  if (weak.length) await db.query("UPDATE memory_pending SET candidate=true WHERE run_id=ANY($1) AND NOT candidate", [weak]);
  if (!entries.some((m) => m.explicit) && !entries.some((m) => m.sources.some((r) => r.aged)) && retained.size < 4) return;
  if (!entries.some((m) => m.explicit) && new Set(entries.flatMap((m) => m.sources.map((r) => r.session_id))).size < 2) return;
  const eligible = notes.filter((m) => !permanentlyBlocked(blocked, project, m));
  // Do not keep spending a batch on older singletons when no new signal fits.
  const first = entries.findIndex((m) => m.sources.some((r) => !r.awaiting));
  entries.unshift(...entries.splice(first, 1));
  const plan = await rankedSemanticRequest(model, profile.id, entries, eligible, process.env.MEMORY_EXPAND_BATCH === "1", scope);
  if (plan) plan.signals = items;
  return plan;
}

async function organize({ workspace, project }, signal, diagnostics, trial = null) {
  const db = database();
  // Rotate only scopes we actually visit, including idle or uncorroborated ones.
  if (!trial) await db.query(`UPDATE memory_pending SET checked_at=clock_timestamp()
    WHERE run_id IN (SELECT run_id FROM memory_pending WHERE project_id IS NOT DISTINCT FROM $1
      AND due<=now() ORDER BY queued LIMIT 1)`, [project]);
  const { version, organizer: model, semantic } = await memorySettings(workspace);
  if (trial && trial.consent !== version) return "disabled";
  if (!await consent(db, workspace, project, version)) return "disabled";
  const rows = await ready(db, project, version, null, trial);
  if (!rows.length) return "notReady";
  const notes = await listMemories(workspace, project);
  const blocked = await barriers(db);
  async function apply(entry, revision) {
    return saveLearnedMemory(workspace, { ...entry, projectId: project }, async (client, current) => {
      signal.throwIfAborted();
      if (!await consent(client, workspace, project, version)) return false;
      const source = await client.query(`SELECT r.id,r.prompt,r.created_at,${projectProof} FROM p1_runs r JOIN p1_sessions s ON s.id=r.session_id
        JOIN p5_model_credentials k ON k.workspace_id=r.workspace_id AND k.enabled AND k.model=$3
        WHERE r.id=ANY($1) AND s.project_id IS NOT DISTINCT FROM $2 AND r.status='completed'
          AND NOT s.temporary AND NOT r.cancel_requested AND ($4::uuid IS NULL OR k.revision=$4)`,
      [entry.runs, project, model, revision ?? null]);
      if (source.rows.length !== entry.runs.length || source.rows.some((r) =>
        entry.sources ? !entry.sources.some((v) => v.run_id === r.id && v.prompt === r.prompt && v.project_name === r.project_name) :
          basicCandidate(r.prompt, project, current)?.content !== entry.content)) return false;
      const limits = await barriers(client);
      // Check both the target and each original source: the two may have
      // different titles, and a block could have arrived during inference.
      for (const row of source.rows) {
        if (forbidden(limits, project, entry, row.created_at, semantic)) return false;
        if (entry.openNames?.some(title => forbidden(limits, project, {title, explicit:true}, row.created_at))) return false;
        if (semantic && limits.size) {
          const original = signalFor(row.prompt, project, row.project_name);
          if (!original || forbidden(limits, project, original, row.created_at, true)) return false;
        }
      }
      if (entry.openNames && current.some(m => competingNote(m,entry,entry.openNames))) return false;
      const titles = m => semantic ? aliasTitles(m.title, m.content) : [m.title];
      const topics = new Set(titles(entry).map(name => memoryTopic(project, name)));
      const others = current.filter(m => m.id !== entry.id && (m.content === entry.content ||
        titles(m).some(name => topics.has(memoryTopic(project, name)))));
      if (entry.neighbour) {
        const [other] = others;
        return semantic && others.length === 1 && other.id === entry.neighbour.id &&
          other.revision === entry.neighbour.revision && compatibleNeighbour(entry, other);
      }
      return others.length === 0;
    });
  }
  const profile = modelProfile(model, process.env, "off");
  const plan = semantic
    ? await prepareSemantic(db, project, rows, notes, blocked, apply, model, profile, [workspace, project, version])
    : await prepareBasic(db, project, rows, notes, blocked, apply, model, profile);
  if (!plan) return;
  const { batch, body, expanded = false } = plan;
  const ids = batch.flatMap((m) => m.runs);
  const ticket = randomUUID();
  const permit = await transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,421809))", [workspace]);
    if (!await consent(client, workspace, project, version)) return;
    const current = await ready(client, project, version, ids, trial);
    const limits = await barriers(client);
    if (semantic) {
      // Recheck all outgoing references under the same lock as edits and clears.
      if (batch.some((m) => m.sources.some((src) => !current.some((r) =>
        r.run_id === src.run_id && r.prompt === src.prompt && r.project_name === src.project_name &&
        !forbidden(limits, project, m, r.created_at, true))))) return;
      const active = await client.query(`SELECT id,revision FROM p3_memories
        WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND stage<>'archived'
        AND (deadline IS NULL OR deadline>now())`, [workspace,project]);
      if (plan.catalog.some(({note}) => !active.rows.some((r) => r.id === note.id && r.revision === note.revision) ||
          permanentlyBlocked(limits, project, note))) return;
    } else if (batch.some((entry) => !current.some((r) => r.run_id === entry.run &&
        basicCandidate(r.prompt, project, notes)?.text === entry.text && !forbidden(limits, project, entry, r.created_at)))) return;
    const { rows: [key] } = await client.query(`SELECT ciphertext,revision FROM p5_model_credentials
      WHERE workspace_id=$1 AND model=$2 AND enabled AND ciphertext IS NOT NULL`, [workspace, model]);
    if (!key) return;
    const apiKey = decryptCredential(modelBinding(workspace, model), key.ciphertext);
    signal.throwIfAborted();
    if (trial) await client.query("SELECT set_config('workbench.memory_trial',$1,true)", [trial.id]);
    const { rows: [{ result }] } = await client.query("SELECT workbench_scope.memory_admit($1,$2,$3,$4,$5) result",
      [project, model, ticket, expanded, process.env.MEMORY_ISOLATED_MODELS === "1"]);
    if (result !== "ok") {
      if (!trial) await client.query(`UPDATE memory_pending SET due=now()+interval '15 minutes'+random()*interval '60 seconds'
        WHERE run_id=ANY($1)`, [ids]);
      return { result };
    }
    // A crash or unknown response must never cause a resend. Only validated
    // singleton signals are reactivated to await a different conversation.
    if (semantic) await client.query("UPDATE memory_pending SET due=now()+interval '31 days' WHERE run_id=ANY($1)", [ids]);
    else await discard(client, ids);
    return { result, apiKey, revision: key.revision };
  });
  if (permit?.result !== "ok") return permit?.result;
  let tokens = null;
  let success = false;
  const waiting = [];
  try {
    const response = await fetch(profile.baseUrl.replace(/\/$/, "") + "/chat/completions", {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
      headers: { Authorization: "Bearer " + permit.apiKey, "Content-Type": "application/json" }, body,
    });
    if (!response.ok) throw new Error("Organizer unavailable");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw new Error("Organizer response too large");
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (Number.isSafeInteger(data.usage?.total_tokens) && data.usage.total_tokens > 0) tokens = data.usage.total_tokens;
    const keep = semantic ? await reviewedActions(data.choices[0], plan, diagnostics) : selectedEvidence(data.choices[0].message.content, batch);
    for (const entry of keep) {
      if (semantic && !entry.id && !entry.explicit && new Set(entry.sources.map((r) => r.session_id)).size < 2) {
        waiting.push(entry.runs[0]);
      } else {
        try {
          await apply(entry, permit.revision);
        } catch (error) {
          // Each write owns a transaction. A concurrently edited or removed
          // target must not cancel unrelated validated entries.
          if (!semantic || !["memoryConflict", "notFound"].includes(error.message)) throw error;
          console.warn("Skipped stale memory target");
        }
      }
    }
    if (diagnostics.skipped) console.info("Skipped unverified memory actions", diagnostics.skipped);
    if (diagnostics.rejected) console.warn("Rejected invalid memory actions", diagnostics.rejected);
    success = true;
    return "sent";
  } finally {
    await db.query("SELECT workbench_scope.memory_settle($1,$2,$3)", [ticket, tokens, success]);
    if (semantic) await transaction(db, async (client) => {
      const retry = success ? waiting : [];
      await discard(client, ids.filter((id) => !retry.includes(id)));
      if (retry.length) await client.query("UPDATE memory_pending SET awaiting=true,candidate=true,due=now() WHERE run_id=ANY($1)", [retry]);
    });
  }
}

export async function checkMemories(signal, diagnostics = {}, manual = false) {
  if (!organizerModel() || signal.aborted) return;
  if (manual && !(await rawDatabase().query("SELECT workbench_scope.memory_trial_waiting() waiting")).rows[0].waiting) return;
  const lock = await rawDatabase().connect();
  const lost = new AbortController();
  const disconnected = () => lost.abort();
  lock.on("error", disconnected);
  let held = false;
  try {
    held = (await lock.query("SELECT pg_try_advisory_lock(421816,0) held")).rows[0].held;
    if (!held) return;
    if (manual) {
      const { rows: [trial] } = await lock.query("SELECT * FROM workbench_scope.take_memory_trial()");
      if (!trial) return;
      let result = "failed";
      try {
        result = await withDatabaseScope({ workspaceId: trial.workspace }, () =>
          organize(trial, AbortSignal.any([signal, lost.signal]), diagnostics, trial)) ?? "checked";
        return result;
      } finally {
        await lock.query("SELECT workbench_scope.finish_memory_trial($1,$2)", [trial.id, result]);
      }
    }
    const { rows } = await lock.query("SELECT * FROM workbench_scope.memory_due()");
    for (const scope of rows) {
      if (signal.aborted || lost.signal.aborted) return;
      try {
        const result = await withDatabaseScope({ workspaceId: scope.workspace },
          () => organize(scope, AbortSignal.any([signal, lost.signal]), diagnostics));
        if (["global", "busy", "sent"].includes(result)) return result;
      } catch {
        console.warn("Memory batch skipped");
      }
    }
  } finally {
    if (held && !lost.signal.aborted) await lock.query("SELECT pg_advisory_unlock(421816,0)").catch(disconnected);
    lock.removeListener("error", disconnected);
    lock.release(lost.signal.aborted);
  }
}

export async function maintainMemories(signal) {
  const { rows } = await rawDatabase().query("SELECT * FROM workbench_scope.memory_maintenance()");
  for (const {workspace, project} of rows) {
    if (signal.aborted) break;
    await withDatabaseScope({ workspaceId: workspace }, () => maintainScope(workspace, project))
      .catch(() => console.warn("Memory maintenance deferred"));
  }
}

export async function runOrganizer(signal) {
  let nextSweep = 0, nextCheck = Date.now() + 300000;
  while (!signal.aborted) {
    if (Date.now() >= nextSweep) {
      await maintainMemories(signal).catch(() => console.warn("Memory maintenance unavailable"));
      nextSweep = Date.now() + 3600000;
    }
    await delay(3000, undefined, { signal }).catch(() => {});
    if (signal.aborted) break;
    if (Date.now() >= nextCheck) {
      await checkMemories(signal).catch(() => console.warn("Memory check unavailable"));
      nextCheck = Date.now() + 300000;
    }
    await checkMemories(signal, {}, true).catch(() => console.warn("Memory trial unavailable"));
  }
}
