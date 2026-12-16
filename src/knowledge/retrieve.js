import { database } from "../database/client.js";
import { bm25, posting } from "./index.js";
import { rank, readVersion } from "./query.js";
import { unavailable } from "./catalog.js";

export const keyOf = (b) => [b.collection_id, b.revision_id, b.ordinal].join("/");
export const reference = ({ collection_id, document_id, revision_id, ordinal }) => ({
  collection_id,
  document_id,
  revision_id,
  ordinal,
});

export async function directory(workspace, ids) {
  return (
    await database().query(
      `
    SELECT d.collection_id,d.id AS document_id,d.revision_id,d.path,d.title,d.state,d.issue,d.coverage,
      left(string_agg(DISTINCT b.heading,' / '),1000) AS headings
    FROM kb_documents d LEFT JOIN kb_blocks b
    ON (d.workspace_id,d.collection_id,d.id,d.revision_id)=(b.workspace_id,b.collection_id,b.document_id,b.revision_id)
    WHERE d.workspace_id=$1 AND d.collection_id=ANY($2)
    GROUP BY d.workspace_id,d.collection_id,d.id ORDER BY d.path,d.id LIMIT 4097`,
      [workspace, ids]
    )
  ).rows;
}

export function candidates(docs, rows, query) {
  const body = new Map();
  for (const row of rows) body.set(row.revision_id, Math.max(row.score, body.get(row.revision_id) ?? 0));
  const catalog = docs.filter((d) => ["ready", "partial"].includes(d.state));
  const counts = catalog.map((d) => posting([d.title, d.path, d.headings].join(" ")));
  const scores = bm25(counts, query, counts.length, counts.reduce((sum, r) => sum + r.length, 0) / counts.length);
  return catalog
    .map((doc, i) => ({ ...doc, score: (body.get(doc.revision_id) ?? 0) + 0.7 * scores[i] }))
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score);
}

export async function discover(workspace, ids, query) {
  const [base, docs] = await Promise.all([rank(workspace, ids, query), directory(workspace, ids)]);
  const choices = [];
  let stale = 0;
  for (const doc of candidates(docs, base, query)) {
    if (choices.length === 10 || stale >= 20) break;
    try {
      await readVersion(workspace, doc);
    } catch (error) {
      if (error.status !== 404) throw error;
      stale++;
      continue;
    }
    choices.push(doc);
  }
  return { choices, stale, base };
}

// Same seven-block budget for all routes. Reserve one raw hit and up to
// three distinct expanded documents before filling by fused score.
export function fuse(base, extra, chosen = [], route = "improved") {
  const merged = new Map();
  for (const [rows, weight] of [
    [base, 1],
    [extra, 0.76],
  ])
    for (const row of rows) {
      const key = keyOf(row);
      const score = (merged.get(key)?.score ?? 0) + weight * row.score;
      merged.set(key, { ...row, score });
    }
  const order = [...merged.values()];
  for (const row of order) if (chosen.includes(row.document_id)) row.score += 0.4;
  order.sort((a, b) => b.score - a.score);
  const top = [...new Set(order.map((r) => r.document_id))].slice(0, 5);
  const selected = new Map();
  const counts = new Map();
  function pick(row, limit) {
    if (!row || selected.size >= 7 || selected.has(keyOf(row))) return;
    const count = counts.get(row.document_id) ?? 0;
    if (count >= limit) return;
    selected.set(keyOf(row), merged.get(keyOf(row)));
    counts.set(row.document_id, count + 1);
  }
  if (route === "improved") {
    pick(base[0], 1);
    // When the question explicitly asks for an exception, keep both sides
    // of the rule before synonym boosts crowd out a less common clause.
    if (base.some(row => row.exception)) {
      pick(base.find(row => row.exception), 3);
      pick(base.find(row => !row.exception), 3);
    }
    // A comparison can mention two sections of the same file.
    pick(extra[0], 3);
    for (const id of chosen) pick(order.find(r => r.document_id === id), 1);
    for (const row of base) if (row.clause) pick(row, 3);
    // Only reserve one adjacent hit. Both must be ranked in the same
    // revision and section, and selected sources keep their first position.
    // Compare both halves using the user's wording. A synonym search can
    // otherwise switch a single-item question to a collection example.
    let pair, strongest = 0;
    if (base.some(row => row.compareNext)) {
      const raw = new Map(base.map(r => [keyOf(r),r.score]));
      for (const row of base) {
        if (!row.compareNext || !top.includes(row.document_id)) continue;
        const score = Math.min(row.score, raw.get(keyOf({...row,ordinal: row.ordinal+1})) ?? 0);
        if (score > strongest) { pair = row; strongest = score; }
      }
    }
    // A list example may have been selected instead of either half. Admit
    // the pair together, without exceeding the global or per-document cap.
    if (pair && !selected.has(keyOf(pair)) && selected.size <= 5 &&
        (counts.get(pair.document_id) ?? 0) <= 1) pick(pair, 3);
    const lead = (pair && selected.has(keyOf(pair)) ? pair : null) ?? order.find(row => row.compareNext && selected.has(keyOf(row))) ??
      order.find(row => row.comparePrevious && selected.has(keyOf(row)));
    if (lead && selected.size < 7)
      pick(merged.get(keyOf({ ...lead, ordinal: lead.ordinal + (lead.compareNext ? 1 : -1) })), 3);
    // A setup example often starts one block after the required installation.
    for (const row of order) {
      if (!row.setupPrevious || !selected.has(keyOf(row))) continue;
      const prior = merged.get(keyOf({ ...row, ordinal: row.ordinal - 1 }));
      if (prior && !selected.has(keyOf(prior))) {
        pick(prior, 3);
        break;
      }
    }
    let sections = 0;
    for (const row of extra) {
      if (!row.section) continue;
      pick(row, 3);
      if (++sections === 2) break;
    }
    // An example just after a section opening may rely on its preconditions.
    for (const id of top.slice(0, 2)) {
      if (selected.size >= 5) break; // Leave two slots for other high-scoring hits.
      const lead = order.find(row => row.document_id === id);
      if (lead.followsOpening && selected.has(keyOf(lead)))
        pick(merged.get(keyOf({ ...lead, ordinal: lead.ordinal - 1 })), 2);
    }
    // Multi-source questions often need the rule next to an example. Keep a
    // second comparably strong hit per selected file within the same budget.
    if (chosen.length > 1) {
      for (const id of chosen) {
        const matches = order.filter(row => row.document_id === id);
        if (matches.length > 1 && matches[1].score >= 0.9 * matches[0].score) {
          pick(matches[0], 2);
          pick(matches[1], 2);
        }
      }
    }
    for (const row of extra) {
      if (selected.size >= 4) break;
      pick(row, 1);
    }
  }
  for (const id of top.slice(0, 4))
    pick(
      order.find((r) => r.document_id === id),
      1
    );
  for (const row of order) if (top.includes(row.document_id)) pick(row, 3);
  return [...selected.values()].sort((a, b) => b.score - a.score);
}

export async function supplement(workspace, ids, query, keywords, chosen, baseHits) {
  if (keywords.length > 8 || chosen.length > 3) throw unavailable();
  const [base, extra] = await Promise.all([
    baseHits ?? rank(workspace, ids, query),
    keywords.join(" ").trim() ? rank(workspace, ids, keywords.join(" "), { sections: true, question: query }) : [],
  ]);
  return fuse(base, extra, chosen);
}

// One focused read can cover several documents. Never repeat an already issued block.
export function unreadHits(hits, issued, document) {
  const seen = new Set(issued.map(keyOf));
  const fresh = hits.filter(r => (!document || r.document_id === document) && !seen.has(keyOf(r)));
  const section = fresh.find(r => r.section);
  const result = section ? [section] : [];
  for (const row of fresh) {
    if (!row || result.some(r => r.document_id === row.document_id)) continue;
    result.push(row);
    if (result.length === 3) break;
  }
  return result;
}
