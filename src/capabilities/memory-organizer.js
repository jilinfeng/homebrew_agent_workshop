import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { database, rawDatabase, transaction, withDatabaseScope } from "../database/client.js";
import { requireModel, runtimeConfig } from "../config/runtime.js";
import { modelBinding } from "../agent-runtime/model-credentials.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { decryptCredential } from "./credentials.js";
import { hasCredential } from "./memory-credentials.js";
import { digest } from "./memory-files.js";
import { backfillEpisodeEmbedding, backfillMemoryEmbedding } from "./memory-embeddings.js";
import { conflictDedupeKey } from "./memory-conflicts.js";
import { saveEpisode } from "./memory-episodes.js";
import { buildOrganizerSystemPrompt, getEffectivePolicy, normalizeTopicKey } from "./memory-policy.js";
import { listMemories, maintainScope, memoryTopic, saveLearnedMemory, searchMemories } from "./memory.js";
import { memorySettings, organizerModel } from "./memory-settings.js";
import { estimateTokens } from "../usage/context-trace.js";

const MAX_SEGMENT_BYTES = 8000;
const MAX_BATCH_SEGMENTS = 3;
const MAX_PROMPT_NOTES = 16;
const MAX_PROMPT_CANDIDATES = 12;
const MAX_OUTPUT_TOKENS = 6000;
const MAX_RESERVATION_TOKENS = 16000;

async function consent(client, workspace, project, version) {
  const settings = await memorySettings(workspace, client);
  if (!settings.automatic || settings.version !== version || settings.excluded.includes(project)) return false;
  const config = await runtimeConfig(client);
  requireModel(config, settings.organizer);
  return config.tools.memory_edit !== 2;
}

// Strip fenced code blocks, tool transcripts, reasoning remnants and any echo of injected notes.
export function sanitizeAssistantText(raw, injectedTexts = []) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let text = raw.replace(/```[\s\S]*?```/gu, " ").replace(/<[|｜]+DSML[\s\S]*$/iu, " ");
  // Remove exact echoes of previously injected memory snippets so old memories cannot self-reinforce.
  for (const snippet of injectedTexts) {
    if (typeof snippet === "string" && snippet.trim().length >= 8) {
      text = text.split(snippet.trim()).join(" ");
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > 600) text = text.slice(0, 600).trim();
  if (!text || hasCredential(text)) return "";
  return text;
}

function normalizeForQuote(text) {
  return String(text ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function quoteMatches(quote, text) {
  const q = normalizeForQuote(quote);
  const t = normalizeForQuote(text);
  if (!q || q.length < 2 || !t) return false;
  return t.includes(q);
}

// Split pending runs into contiguous session segments without crossing excluded/missing turns.
// Every segment is strictly bounded by MAX_SEGMENT_BYTES and carries a deterministic segment_id.
export function buildSegments(rows, { multiTurn = false, sessionOrderMap = new Map(), injectedByRun = new Map(), maxBytes = MAX_SEGMENT_BYTES } = {}) {
  const bySession = new Map();
  for (const row of rows) {
    const arr = bySession.get(row.session_id) ?? [];
    arr.push(row);
    bySession.set(row.session_id, arr);
  }
  const segments = [];
  for (const [sessionId, sessionRows] of bySession) {
    sessionRows.sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || a.run_id.localeCompare(b.run_id));
    const orderedIds = sessionOrderMap.get(sessionId);
    const indexById = orderedIds ? new Map(orderedIds.map((id, idx) => [id, idx])) : null;

    let current = [];
    let currentBytes = 0;
    let lastIdx = null;
    const flush = () => {
      if (!current.length) return;
      const runIds = current.map((r) => r.run_id);
      const segId = `seg-${digest(JSON.stringify([sessionId, runIds])).slice(0, 24)}`;
      segments.push({
        segmentId: segId,
        sessionId,
        runs: current,
        runIds,
        occurredAt: new Date(current[0].created_at),
        endAt: new Date(current.at(-1).created_at),
        messages: current.flatMap((r, i) => {
          const msgs = [];
          const userText = String(r.prompt ?? "").trim();
          if (userText && !hasCredential(userText)) {
            msgs.push({ ref: `U${i + 1}`, role: "user", runId: r.run_id, seq: i * 2, text: userText, createdAt: r.created_at });
          }
          if (multiTurn && r.answer) {
            const assistantText = sanitizeAssistantText(r.answer, injectedByRun.get(r.run_id) ?? []);
            if (assistantText) {
              msgs.push({ ref: `A${i + 1}`, role: "assistant", runId: r.run_id, seq: i * 2 + 1, text: assistantText, createdAt: r.created_at });
            }
          }
          return msgs;
        }),
      });
      current = [];
      currentBytes = 0;
      lastIdx = null;
    };

    for (const row of sessionRows) {
      const userText = String(row.prompt ?? "").trim();
      // Skip runs with credential content so they cannot pollute adjacent turns.
      if (!userText || hasCredential(userText)) {
        flush();
        continue;
      }
      const pos = indexById?.get(row.run_id);
      if (lastIdx !== null && pos !== undefined && pos !== lastIdx + 1) {
        // Break segment across any excluded/unregistered run.
        flush();
      }
      const assistantLen = multiTurn && row.answer ? Math.min(600, Buffer.byteLength(row.answer)) : 0;
      const rowBytes = Buffer.byteLength(userText) + assistantLen + 64;
      if (current.length && currentBytes + rowBytes > maxBytes) {
        flush();
      }
      current.push(row);
      currentBytes += rowBytes;
      lastIdx = pos ?? null;
    }
    flush();
  }
  return segments;
}

// Extract complete JSON object elements from a named top-level array in a truncated JSON payload.
function extractCompleteObjects(raw, fieldName) {
  const key = `"${fieldName}"`;
  const idx = raw.indexOf(key);
  if (idx < 0) return [];
  const arrStart = raw.indexOf("[", idx + key.length);
  if (arrStart < 0) return [];
  const items = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let objStart = -1;
  for (let i = arrStart + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") { inString = true; continue; }
    if (ch === "{") {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && objStart >= 0) {
        try {
          items.push(JSON.parse(raw.slice(objStart, i + 1)));
        } catch {
          // Ignore malformed element
        }
        objStart = -1;
      } else if (depth < 0) {
        break;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }
  return items;
}

export function parseOrganizerJson(rawOutput, { allowTruncated = false } = {}) {
  if (rawOutput && typeof rawOutput === "object") return { parsed: rawOutput, recovered: false };
  if (typeof rawOutput !== "string") return { parsed: null, recovered: false };
  try {
    return { parsed: JSON.parse(rawOutput), recovered: false };
  } catch {
    if (!allowTruncated) return { parsed: null, recovered: false };
    const semantic = extractCompleteObjects(rawOutput, "semantic");
    const episodes = extractCompleteObjects(rawOutput, "episodes");
    if (!semantic.length && !episodes.length) return { parsed: null, recovered: false };
    return { parsed: { semantic, episodes }, recovered: true };
  }
}

// Deterministic server-side validation of model JSON output.
// Checks schema, ref ownership, option-before-confirmation order, verbatim quote location,
// target revision, lock protection, and high-confidence credential checks.
export function validateOrganizerOutput(rawOutput, { segments, noteMap, candidateMap, multiTurn, allowTruncated = false }) {
  const { parsed, recovered } = parseOrganizerJson(rawOutput, { allowTruncated });
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.semantic ?? [])) {
    return { semantic: [], episodes: [], rejected: 1, recovered: false };
  }
  const segMap = new Map(segments.map((s) => [s.segmentId, s]));
  const acceptedSemantic = [];
  const acceptedEpisodes = [];
  let rejected = 0;

  for (const action of parsed.semantic ?? []) {
    if (!action || typeof action !== "object") { rejected++; continue; }
    const op = action.op;
    if (!["ADD", "REINFORCE", "UPDATE", "CONFLICT", "IGNORE"].includes(op)) { rejected++; continue; }
    if (op === "IGNORE") continue;

    const seg = segMap.get(action.segmentId);
    if (!seg) { rejected++; continue; }
    const msgByRef = new Map(seg.messages.map((m) => [m.ref, m]));

    const userRefs = Array.isArray(action.userRefs) ? [...new Set(action.userRefs)] : [];
    const optionRefs = Array.isArray(action.optionRefs) ? [...new Set(action.optionRefs)] : [];
    if (!userRefs.length || userRefs.some((r) => msgByRef.get(r)?.role !== "user")) { rejected++; continue; }
    if (optionRefs.some((r) => !multiTurn || msgByRef.get(r)?.role !== "assistant")) { rejected++; continue; }

    // Enforce option <= confirmation temporal ordering.
    const maxUserSeq = Math.max(...userRefs.map((r) => msgByRef.get(r).seq));
    if (optionRefs.some((r) => msgByRef.get(r).seq > maxUserSeq)) { rejected++; continue; }

    // Require verbatim quote traceable to at least one cited message in this segment.
    const quote = typeof action.quote === "string" ? action.quote.trim() : "";
    const citedMsgs = [...userRefs, ...optionRefs].map((r) => msgByRef.get(r));
    if (!quote || !citedMsgs.some((m) => quoteMatches(quote, m.text))) { rejected++; continue; }

    const kind = action.kind;
    if (!["preference", "fact", "decision"].includes(kind)) { rejected++; continue; }
    const title = typeof action.title === "string" ? action.title.trim().slice(0, 100) : "";
    const summary = typeof action.summary === "string" ? action.summary.trim().slice(0, 160) : "";
    const content = typeof action.content === "string" ? action.content.trim() : "";
    if (!title || !content || Buffer.byteLength(content) > 16384) { rejected++; continue; }
    if ([title, summary, content, quote].some(hasCredential)) { rejected++; continue; }

    const explicit = action.explicit === true;
    const confidence = ["high", "medium", "low"].includes(action.confidence) ? action.confidence : "low";
    const evidenceRuns = [...new Set(userRefs.map((r) => msgByRef.get(r).runId))];
    const optionRuns = [...new Set(optionRefs.map((r) => msgByRef.get(r).runId))];
    const reason = typeof action.reason === "string" ? action.reason.trim().slice(0, 300) : "";

    if (op === "REINFORCE" || op === "UPDATE" || op === "CONFLICT") {
      const targetKey = typeof action.target === "string" ? action.target : null;
      const targetNote = targetKey ? noteMap.get(targetKey) : null;
      const targetCand = targetKey ? candidateMap.get(targetKey) : null;
      if (op === "CONFLICT") {
        if (!targetNote) { rejected++; continue; }
        acceptedSemantic.push({
          op: "CONFLICT", segmentId: seg.segmentId, kind, title, summary, content,
          explicit, confidence, targetNote, evidenceRuns, optionRuns, quote, reason,
        });
        continue;
      }
      if (op === "REINFORCE" && targetCand && !targetNote) {
        acceptedSemantic.push({
          op: "REINFORCE_CANDIDATE", segmentId: seg.segmentId, kind, title, summary, content,
          explicit, confidence, targetCand, evidenceRuns, optionRuns, quote, reason,
        });
        continue;
      }
      if (!targetNote) { rejected++; continue; }
      if (targetNote.revision !== action.targetRevision) { rejected++; continue; }
      if (targetNote.locked || !targetNote.sourceRun || targetNote.stage === "archived") {
        // Never silently overwrite locked/manual notes; queue as conflict on UPDATE.
        if (op === "UPDATE") {
          acceptedSemantic.push({
            op: "CONFLICT", segmentId: seg.segmentId, kind, title, summary, content,
            explicit, confidence, targetNote, evidenceRuns, optionRuns, quote,
            reason: reason || "Target note is locked or manual.",
          });
        } else {
          rejected++;
        }
        continue;
      }
      // Medium/low-confidence or implicit UPDATEs degrade safely to CONFLICT instead of overwriting.
      if (op === "UPDATE" && (confidence !== "high" || !explicit)) {
        acceptedSemantic.push({
          op: "CONFLICT", segmentId: seg.segmentId, kind, title, summary, content,
          explicit, confidence, targetNote, evidenceRuns, optionRuns, quote,
          reason: reason || "Low/medium-confidence or implicit update requires confirmation.",
        });
        continue;
      }
      acceptedSemantic.push({
        op, segmentId: seg.segmentId, kind, title, summary, content,
        explicit, confidence, targetNote, evidenceRuns, optionRuns, quote, reason,
      });
      continue;
    }

    // ADD
    if (confidence === "low") continue;
    acceptedSemantic.push({
      op: "ADD", segmentId: seg.segmentId, kind, title, summary, content,
      explicit, confidence, evidenceRuns, optionRuns, quote, reason,
    });
  }

  if (multiTurn && Array.isArray(parsed.episodes)) {
    const seenSeg = new Set();
    for (const ep of parsed.episodes) {
      if (!ep || typeof ep !== "object") continue;
      const seg = segMap.get(ep.segmentId);
      if (!seg || seenSeg.has(seg.segmentId)) continue;
      const msgByRef = new Map(seg.messages.map((m) => [m.ref, m]));
      const title = typeof ep.title === "string" ? ep.title.trim().slice(0, 100) : "";
      const summary = typeof ep.summary === "string" ? ep.summary.trim().slice(0, 400) : "";
      if (!title || !summary || hasCredential(title) || hasCredential(summary)) continue;

      const decisions = [];
      const refIds = new Set();
      for (const d of Array.isArray(ep.decisions) ? ep.decisions.slice(0, 8) : []) {
        const msg = msgByRef.get(d?.ref);
        const text = typeof d?.text === "string" ? d.text.trim().slice(0, 200) : "";
        const reasonText = typeof d?.reason === "string" ? d.reason.trim().slice(0, 200) : "";
        const quote = typeof d?.quote === "string" ? d.quote.trim() : "";
        if (!msg || !text || !quote || !quoteMatches(quote, msg.text)) continue;
        if (hasCredential(text) || hasCredential(reasonText) || hasCredential(quote)) continue;
        decisions.push({ text, reason: reasonText, ref: d.ref, quote });
        refIds.add(msg.runId);
      }
      const openItems = [];
      for (const o of Array.isArray(ep.openItems) ? ep.openItems.slice(0, 8) : []) {
        const msg = msgByRef.get(o?.ref);
        const text = typeof o?.text === "string" ? o.text.trim().slice(0, 200) : "";
        const quote = typeof o?.quote === "string" ? o.quote.trim() : "";
        if (!msg || !text || !quote || !quoteMatches(quote, msg.text)) continue;
        if (hasCredential(text) || hasCredential(quote)) continue;
        openItems.push({ text, ref: o.ref, quote });
        refIds.add(msg.runId);
      }
      const sourceRuns = refIds.size ? [...refIds] : seg.runIds;
      seenSeg.add(seg.segmentId);
      acceptedEpisodes.push({
        segmentId: seg.segmentId,
        sessionId: seg.sessionId,
        occurredAt: seg.occurredAt,
        endAt: seg.endAt,
        title,
        summary,
        decisions,
        openItems,
        sourceRuns,
      });
    }
  }

  return { semantic: acceptedSemantic, episodes: acceptedEpisodes, rejected, recovered };
}

async function ready(client, project, version, ids = null, trial = null) {
  const { rows } = await client.query(
    `SELECT q.run_id, q.awaiting, r.prompt, r.answer, r.session_id, r.created_at, r.memory_context,
       q.queued <= now() - interval '24 hours' AS aged
     FROM memory_pending q
     JOIN p1_runs r ON r.id = q.run_id
     JOIN p1_sessions s ON s.id = r.session_id
     WHERE q.project_id IS NOT DISTINCT FROM $1
       AND q.consent = $2
       AND (q.due <= now() OR ($4::boolean AND q.initial_wait))
       AND (NOT $4 OR q.queued <= $6::timestamptz)
       AND ($3::uuid[] IS NULL OR q.run_id = ANY($3))
       AND r.status = 'completed'
       AND NOT s.temporary
       AND s.project_id IS NOT DISTINCT FROM $1
       AND greatest(s.last_finished, s.updated_at) <= now() - make_interval(secs => $5)
       AND NOT EXISTS (SELECT FROM p1_runs active WHERE active.session_id = s.id AND active.status IN ('running', 'queued'))
       AND NOT EXISTS (SELECT FROM p2_runs a WHERE a.execution_id = r.id)
     ORDER BY q.queued, q.run_id
     LIMIT 64`,
    [project, version, ids, !!trial, trial?.idle ?? 1800, trial?.requested ?? null],
  );
  return rows;
}

async function sessionOrders(client, sessionIds) {
  const map = new Map();
  if (!sessionIds.length) return map;
  const { rows } = await client.query(
    `SELECT session_id, id FROM p1_runs
     WHERE session_id = ANY($1)
     ORDER BY session_id, created_at, id`,
    [sessionIds],
  );
  for (const r of rows) {
    const arr = map.get(r.session_id) ?? [];
    arr.push(r.id);
    map.set(r.session_id, arr);
  }
  return map;
}

function discard(client, ids) {
  return ids.length ? client.query("DELETE FROM memory_pending WHERE run_id = ANY($1)", [ids]) : Promise.resolve();
}

async function barriers(client) {
  const { rows } = await client.query("SELECT topic, cutoff, permanent FROM memory_blocks");
  return new Map(rows.map((row) => [row.topic, row]));
}

function isBlocked(blocks, project, title, createdAt, explicit) {
  if (!blocks.size) return false;
  const scope = blocks.get(memoryTopic(project, ""));
  if (scope && createdAt <= scope.cutoff) return true;
  const topic = blocks.get(memoryTopic(project, title));
  return Boolean(topic && (topic.permanent || !explicit || createdAt <= topic.cutoff));
}

async function loadCandidates(client, workspace, project) {
  const { rows } = await client.query(
    `SELECT id, segment_id AS "segmentId", kind, title, summary, content, topic_key AS "topicKey",
       evidence, option_runs AS "optionRuns", quote, consent, policy_version AS "policyVersion", created_at AS "createdAt"
     FROM memory_candidates
     WHERE workspace_id = $1 AND project_id IS NOT DISTINCT FROM $2 AND expires_at > now()
     ORDER BY created_at DESC LIMIT $3`,
    [workspace, project, MAX_PROMPT_CANDIDATES],
  );
  return rows;
}

async function recordConflict(client, { workspace, projectId, item }) {
  const target = item.targetNote;
  const dedupeKey = conflictDedupeKey({
    projectId,
    targetId: target.id,
    proposedTitle: item.title,
    proposedContent: item.content,
    evidence: item.evidenceRuns,
  });
  await client.query(
    `INSERT INTO memory_conflicts(
       workspace_id, project_id, target_id, target_revision, kind,
       proposed_title, proposed_summary, proposed_content, reason, confidence,
       evidence, option_runs, quote, dedupe_key
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (workspace_id, dedupe_key) WHERE status = 'open' DO NOTHING`,
    [
      workspace, projectId, target.id, target.revision, item.kind,
      item.title, item.summary, item.content, item.reason, item.confidence,
      item.evidenceRuns, item.optionRuns, item.quote, dedupeKey,
    ],
  );
}

// Select a byte- and count-bounded batch of valid segments while preserving deferred segments in memory_pending.
// Only runs excluded by credential/empty filtering (absent from all valid segments) are marked dropped.
export function selectBatchSegments(rows, allSegments, maxBatchBytes = MAX_SEGMENT_BYTES * 2, maxSegments = MAX_BATCH_SEGMENTS) {
  const validSegments = allSegments.filter((seg) => seg.messages.some((m) => m.role === "user"));
  const validRunIds = new Set(validSegments.flatMap((s) => s.runIds));
  const batchSegments = [];
  let segBytes = 0;
  for (const seg of validSegments) {
    if (batchSegments.length >= maxSegments) break;
    const size = Buffer.byteLength(JSON.stringify(seg.messages));
    if (batchSegments.length && segBytes + size > maxBatchBytes) break;
    batchSegments.push(seg);
    segBytes += size;
  }
  const droppedRuns = rows.filter((r) => !validRunIds.has(r.run_id)).map((r) => r.run_id);
  const deferredSegments = validSegments.slice(batchSegments.length);
  return { batchSegments, droppedRuns, deferredSegments };
}

async function organize({ workspace, project }, signal, diagnostics, trial = null) {
  const db = database();
  if (!trial) {
    await db.query(
      `UPDATE memory_pending SET checked_at = clock_timestamp()
       WHERE run_id IN (
         SELECT run_id FROM memory_pending WHERE project_id IS NOT DISTINCT FROM $1
           AND due <= now() ORDER BY queued LIMIT 1
       )`,
      [project],
    );
  }
  const settings = await memorySettings(workspace);
  const { version, organizer: model, multiTurnConsent: multiTurn, embeddingConfig } = settings;
  if (trial && trial.consent !== version) return "disabled";
  if (!await consent(db, workspace, project, version)) return "disabled";

  const rows = await ready(db, project, version, null, trial);
  if (!rows.length) return "notReady";

  const notes = (await listMemories(workspace, project)).filter((m) => m.stage !== "archived" && !m.expired);
  const candidates = await loadCandidates(db, workspace, project);
  const blocked = await barriers(db);
  const orderMap = await sessionOrders(db, [...new Set(rows.map((r) => r.session_id))]);

  // Build map of previously injected note snippets per run so echoes are stripped.
  const notesById = new Map(notes.map((n) => [n.id, n]));
  const injectedByRun = new Map();
  for (const r of rows) {
    const refs = r.memory_context?.refs ?? [];
    const snippets = refs.map((ref) => notesById.get(ref.id)?.content).filter(Boolean);
    if (snippets.length) injectedByRun.set(r.run_id, snippets);
  }

  const allSegments = buildSegments(rows, { multiTurn, sessionOrderMap: orderMap, injectedByRun });
  const { batchSegments, droppedRuns } = selectBatchSegments(rows, allSegments);
  if (!batchSegments.length) {
    if (droppedRuns.length) await discard(db, droppedRuns);
    return "checked";
  }

  // Pick relevant existing notes using general lexical search over the concatenated user text.
  const combinedQuery = batchSegments.flatMap((s) => s.messages.filter((m) => m.role === "user").map((m) => m.text)).join(" ").slice(0, 1000);
  const relevantNotes = searchMemories(notes, combinedQuery, false).slice(0, MAX_PROMPT_NOTES);
  const seenNoteIds = new Set(relevantNotes.map((n) => n.id));
  for (const n of notes) {
    if (relevantNotes.length >= MAX_PROMPT_NOTES) break;
    if (!seenNoteIds.has(n.id)) relevantNotes.push(n);
  }

  const noteMap = new Map();
  const catalogRows = relevantNotes.map((note, idx) => {
    const editable = Boolean(note.sourceRun && !note.locked && note.stage !== "archived" && !note.expired);
    const key = `${editable ? "M" : "R"}${idx + 1}`;
    noteMap.set(key, note);
    return {
      ref: key,
      revision: note.revision,
      kind: note.kind,
      title: note.title,
      text: hasCredential(note.summary || note.content) ? "" : (note.summary || note.content).slice(0, 600),
      editable,
    };
  }).filter((r) => r.text);

  const candidateMap = new Map();
  const candidateRows = candidates.map((cand, idx) => {
    const key = `C${idx + 1}`;
    candidateMap.set(key, cand);
    return {
      ref: key,
      kind: cand.kind,
      title: cand.title,
      text: hasCredential(cand.content) ? "" : cand.content.slice(0, 400),
      topicKey: cand.topicKey,
    };
  }).filter((r) => r.text);

  const policy = await getEffectivePolicy(workspace, project, db);
  const profile = modelProfile(model, process.env, "off");
  const systemPrompt = buildOrganizerSystemPrompt(policy.effective, { multiTurn });
  const userPayload = JSON.stringify({
    notes: catalogRows,
    candidates: candidateRows,
    segments: batchSegments.map((s) => ({
      segmentId: s.segmentId,
      occurredAt: s.occurredAt.toISOString(),
      endAt: s.endAt.toISOString(),
      messages: s.messages.map(({ ref, role, text }) => ({ ref, role, text })),
    })),
  });
  const body = JSON.stringify({
    model: profile.id,
    stream: false,
    temperature: 0,
    max_tokens: MAX_OUTPUT_TOKENS,
    ...(model === "qwen" ? { chat_template_kwargs: { enable_thinking: false } } : { thinking: { type: "disabled" } }),
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPayload },
    ],
  });

  const reservedCost = Math.min(
    MAX_RESERVATION_TOKENS,
    Math.max(1600, estimateTokens(systemPrompt) + estimateTokens(userPayload) + MAX_OUTPUT_TOKENS),
  );
  const batchRunIds = batchSegments.flatMap((s) => s.runIds);
  const ticket = randomUUID();

  const permit = await transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 421809))", [workspace]);
    if (!await consent(client, workspace, project, version)) return;
    const current = await ready(client, project, version, batchRunIds, trial);
    if (current.length !== batchRunIds.length) return;
    const livePolicy = await getEffectivePolicy(workspace, project, client);
    if (livePolicy.versionKey !== policy.versionKey) return;
    const { rows: [key] } = await client.query(
      `SELECT ciphertext, revision FROM p5_model_credentials
       WHERE workspace_id = $1 AND model = $2 AND enabled AND ciphertext IS NOT NULL`,
      [workspace, model],
    );
    if (!key) return;
    const apiKey = decryptCredential(modelBinding(workspace, model), key.ciphertext);
    signal.throwIfAborted();
    if (trial) await client.query("SELECT set_config('workbench.memory_trial', $1, true)", [trial.id]);
    const expanded = batchSegments.length > 1 || reservedCost > 6800;
    const { rows: [{ result }] } = await client.query(
      "SELECT workbench_scope.memory_admit($1, $2, $3, $4, $5, $6) result",
      [project, model, ticket, expanded, process.env.MEMORY_ISOLATED_MODELS === "1", reservedCost],
    );
    if (result !== "ok") {
      if (!trial) {
        await client.query(
          `UPDATE memory_pending SET due = now() + interval '15 minutes' + random() * interval '60 seconds'
           WHERE run_id = ANY($1)`,
          [batchRunIds],
        );
      }
      return { result };
    }
    await discard(client, [...batchRunIds, ...droppedRuns]);
    return { result, apiKey, revision: key.revision };
  });
  if (permit?.result !== "ok") return permit?.result;

  let tokens = null;
  let success = false;
  try {
    const response = await fetch(profile.baseUrl.replace(/\/$/, "") + "/chat/completions", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: { Authorization: "Bearer " + permit.apiKey, "Content-Type": "application/json" },
      body,
    });
    if (!response.ok) throw new Error("Organizer unavailable");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 131072) throw new Error("Organizer response too large");
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (Number.isSafeInteger(data.usage?.total_tokens) && data.usage.total_tokens > 0) tokens = data.usage.total_tokens;
    const choice = data.choices?.[0];
    const truncated = choice?.finish_reason === "length";
    if (truncated) {
      console.warn("Memory organizer output truncated", { segments: batchSegments.length, maxOutputTokens: MAX_OUTPUT_TOKENS });
    }
    const rawContent = choice?.message?.content ?? "{}";
    const validated = validateOrganizerOutput(rawContent, {
      segments: batchSegments, noteMap, candidateMap, multiTurn, allowTruncated: truncated,
    });
    diagnostics.rejected = (diagnostics.rejected ?? 0) + validated.rejected;
    diagnostics.episodes = validated.episodes.length;
    if (truncated) diagnostics.truncated = true;

    const toEmbedMemories = [];
    const toEmbedEpisodes = [];

    for (const action of validated.semantic) {
      const seg = batchSegments.find((s) => s.segmentId === action.segmentId);
      if (action.op === "CONFLICT") {
        await transaction(db, async (client) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 421809))", [workspace]);
          if (!await consent(client, workspace, project, version)) return;
          const limits = await barriers(client);
          if (isBlocked(limits, project, action.targetNote.title, seg.endAt, action.explicit)) return;
          await recordConflict(client, { workspace, projectId: project, item: action });
        });
        continue;
      }

      if (action.op === "REINFORCE_CANDIDATE") {
        const cand = action.targetCand;
        const combinedEvidence = [...new Set([...cand.evidence, ...action.evidenceRuns])];
        const combinedOptions = [...new Set([...(cand.optionRuns ?? []), ...action.optionRuns])];
        const sessionsRes = await db.query(
          "SELECT DISTINCT session_id FROM p1_runs WHERE workspace_id = $1 AND id = ANY($2)",
          [workspace, combinedEvidence],
        );
        if (sessionsRes.rowCount >= 2) {
          const saved = await saveLearnedMemory(
            workspace,
            {
              projectId: project,
              kind: cand.kind,
              title: cand.title,
              summary: cand.summary,
              content: cand.content,
              runs: combinedEvidence,
              optionRuns: combinedOptions,
              explicitRuns: action.explicit ? action.evidenceRuns : [],
              explicit: action.explicit,
            },
            async (client) => {
              if (!await consent(client, workspace, project, version)) return false;
              const limits = await barriers(client);
              if (isBlocked(limits, project, cand.title, seg.endAt, action.explicit)) return false;
              await client.query("DELETE FROM memory_candidates WHERE workspace_id = $1 AND id = $2", [workspace, cand.id]);
              return true;
            },
          );
          if (saved?.id) toEmbedMemories.push(saved);
        } else {
          await db.query(
            `UPDATE memory_candidates SET evidence = $3, option_runs = $4, expires_at = clock_timestamp() + interval '30 days'
             WHERE workspace_id = $1 AND id = $2`,
            [workspace, cand.id, combinedEvidence, combinedOptions],
          );
        }
        continue;
      }

      if (action.op === "ADD" && !action.explicit) {
        // Implicit preference/decision: store as pending candidate until corroborated by a second session.
        const topicKey = normalizeTopicKey(action.title);
        await transaction(db, async (client) => {
          if (!await consent(client, workspace, project, version)) return;
          const limits = await barriers(client);
          if (isBlocked(limits, project, action.title, seg.endAt, false)) return;
          await client.query(
            `INSERT INTO memory_candidates(
               workspace_id, project_id, segment_id, kind, title, summary, content,
               topic_key, evidence, option_runs, quote, consent, policy_version
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             ON CONFLICT (workspace_id, segment_id, topic_key) DO NOTHING`,
            [
              workspace, project, action.segmentId, action.kind, action.title, action.summary, action.content,
              topicKey, action.evidenceRuns, action.optionRuns, action.quote, version, policy.workspaceVersion ?? randomUUID(),
            ],
          );
        });
        continue;
      }

      // High-confidence explicit ADD, REINFORCE, or UPDATE
      const targetId = action.op === "ADD" ? null : action.targetNote.id;
      const targetRevision = action.op === "ADD" ? 0 : action.targetNote.revision;
      const content = action.op === "REINFORCE" ? action.targetNote.content : action.content;
      const title = action.op === "REINFORCE" ? action.targetNote.title : action.title;
      const summary = action.op === "REINFORCE" ? action.targetNote.summary : action.summary;

      try {
        const saved = await saveLearnedMemory(
          workspace,
          {
            id: targetId,
            revision: targetRevision,
            projectId: project,
            kind: action.op === "ADD" ? action.kind : action.targetNote.kind,
            title,
            summary,
            content,
            runs: action.evidenceRuns,
            optionRuns: action.optionRuns,
            explicitRuns: action.explicit ? action.evidenceRuns : [],
            explicit: action.explicit,
            allowSameTime: action.op === "UPDATE",
          },
          async (client) => {
            signal.throwIfAborted();
            if (!await consent(client, workspace, project, version)) return false;
            const livePolicy = await getEffectivePolicy(workspace, project, client);
            if (livePolicy.versionKey !== policy.versionKey) return false;
            const limits = await barriers(client);
            if (isBlocked(limits, project, title, seg.endAt, action.explicit)) return false;
            const sourceCheck = await client.query(
              `SELECT r.id FROM p1_runs r JOIN p1_sessions s ON s.id = r.session_id
               JOIN p5_model_credentials k ON k.workspace_id = r.workspace_id AND k.enabled AND k.model = $3 AND k.revision = $4
               WHERE r.id = ANY($1) AND s.project_id IS NOT DISTINCT FROM $2
                 AND r.status = 'completed' AND NOT s.temporary AND NOT r.cancel_requested`,
              [[...new Set([...action.evidenceRuns, ...action.optionRuns])], project, model, permit.revision],
            );
            const needCount = new Set([...action.evidenceRuns, ...action.optionRuns]).size;
            return sourceCheck.rowCount === needCount;
          },
        );
        if (saved?.id && saved.hash && action.op !== "REINFORCE") {
          toEmbedMemories.push(saved);
        }
      } catch (error) {
        if (!["memoryConflict", "notFound"].includes(error.message)) throw error;
        console.warn("Skipped stale memory target");
      }
    }

    for (const ep of validated.episodes) {
      const savedEp = await transaction(db, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 421809))", [workspace]);
        if (!await consent(client, workspace, project, version)) return null;
        return saveEpisode(client, { workspace, projectId: project, ...ep });
      });
      if (savedEp?.id) toEmbedEpisodes.push({ ...savedEp, text: `${ep.title}\n${ep.summary}` });
    }

    // Async best-effort embedding backfill after commit (never blocks or fails the batch).
    if (embeddingConfig?.enabled) {
      for (const m of toEmbedMemories) {
        await backfillMemoryEmbedding(db, {
          workspace, id: m.id, revision: m.revision, hash: m.hash,
          text: `${m.title}\n${m.summary || m.content}`, embeddingConfig,
        });
      }
      for (const ep of toEmbedEpisodes) {
        await backfillEpisodeEmbedding(db, {
          workspace, id: ep.id, revision: ep.revision,
          text: ep.text, embeddingConfig,
        });
      }
    }

    success = true;
    return "sent";
  } finally {
    await db.query("SELECT workbench_scope.memory_settle($1, $2, $3)", [ticket, tokens, success]);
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
    held = (await lock.query("SELECT pg_try_advisory_lock(421816, 0) held")).rows[0].held;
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
        await lock.query("SELECT workbench_scope.finish_memory_trial($1, $2)", [trial.id, result]);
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
    if (held && !lost.signal.aborted) await lock.query("SELECT pg_advisory_unlock(421816, 0)").catch(disconnected);
    lock.removeListener("error", disconnected);
    lock.release(lost.signal.aborted);
  }
}

export async function maintainMemories(signal) {
  const { rows } = await rawDatabase().query("SELECT * FROM workbench_scope.memory_maintenance()");
  for (const { workspace, project } of rows) {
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
