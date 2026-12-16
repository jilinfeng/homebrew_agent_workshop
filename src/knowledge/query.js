import { database } from "../database/client.js";
import { RequestError, uuid } from "../workbench/request.js";
import { collection, liveSource, sourceToken, unavailable } from "./catalog.js";
import { bm25, clip, terms } from "./index.js";
import { validateLocator } from "./local-source.js";

export async function documents(workspace, id, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 4096) throw unavailable();
  const c = await collection(workspace, id);
  if (!c.enabled) return [];
  const { rows } = await database().query(
    `SELECT id,revision_id,path,size,state,issue,coverage,updated_at,version
    FROM kb_documents WHERE workspace_id=$1 AND collection_id=$2 ORDER BY path,id LIMIT 51 OFFSET $3`,
    [workspace, id, offset]
  );
  return rows.map(({ version, ...doc }) => ({
    ...doc, sourceToken: c.project_id ? null : sourceToken(id, doc.path, version),
  }));
}

// All content leaves this module through a fresh source check. The database
// stores postings and parsed blocks; a stale row confers no read permission.
export async function readVersion(workspace, ref, client = database()) {
  if (![ref.collection_id, ref.document_id, ref.revision_id].every((v) => uuid.test(v))) throw unavailable();
  const c = await collection(workspace, ref.collection_id, client);
  if (!c.enabled) throw unavailable();
  const {
    rows: [doc],
  } = await client.query(
    `SELECT * FROM kb_documents
    WHERE workspace_id=$1 AND collection_id=$2 AND id=$3 AND revision_id=$4 AND state IN ('ready','partial')`,
    [workspace, c.id, ref.document_id, ref.revision_id]
  );
  if (!doc) throw unavailable();
  const bytes = await liveSource(c, doc, client);
  return { doc, bytes };
}

export async function readBlocks(workspace, ref, radius = 0) {
  const { doc } = await readVersion(workspace, ref);
  if (!Number.isSafeInteger(ref.ordinal) || ref.ordinal < 0 || ref.ordinal > 100000) throw unavailable();
  const { rows } = await database().query(
    `SELECT collection_id,document_id,revision_id,ordinal,heading,body,locator
    FROM kb_blocks WHERE workspace_id=$1 AND collection_id=$2 AND document_id=$3 AND revision_id=$4
    AND ordinal BETWEEN $5 AND $6 ORDER BY ordinal`,
    [workspace, doc.collection_id, doc.id, doc.revision_id, ref.ordinal - radius, ref.ordinal + radius]
  );
  if (!rows.some((b) => b.ordinal === ref.ordinal)) throw unavailable();
  for (const b of rows) validateLocator(doc.path, b.locator);
  return {
    path: doc.path,
    title: doc.title,
    commit: doc.version.commit,
    sha256: doc.version.sha256,
    issue: doc.issue,
    coverage: doc.coverage,
    blocks: rows,
  };
}

const exceptionTerms = new Set(["例外", "特例", "除外", "豁免", "exception", "exceptions"]);
export function asksForException(query) {
  return terms(query).some(token => exceptionTerms.has(token));
}

// Prefer a named subsection over a document whose title mentions the same term.
// Only the innermost heading counts. Markdown anchors are navigation metadata.
export function sectionMatch(heading, query, previousHeading) {
  if (!heading?.includes(" / ") || heading === previousHeading) return false;
  const leaf = heading.split(" / ").at(-1).replace(/%?\{#[^}]+\}%?/gu, "").replace(/[`*_]/gu, "").trim();
  if (!leaf || leaf.length < 2) return false;
  const name = leaf.normalize("NFKC").toLowerCase();
  return /\p{Script=Han}/u.test(name) ? query.includes(name) : query.split(/[,，;；\s]+/u).includes(name) || name === query;
}

// Prefer a neighbouring version explanation in the same section. A list
// example is not a substitute for a single-item example (or vice versa).
export function comparisonScope(question, heading) {
  if (!heading?.includes(" / ") || !/(?:前后|之前|以前|之后|以后|版本.{0,12}(?:差异|变化|区别)|\b(?:before|after|versus)\b)/iu.test(question)) return false;
  const plural = /列表|数组|多个|批量|循环|v-for|\b(?:array|list|multiple)\b/iu;
  const single = /单个|单一|单项|\bsingle\b/iu;
  return !(single.test(question) && !plural.test(question) && plural.test(heading)) &&
    !(plural.test(question) && !single.test(question) && single.test(heading));
}

// Reuse the same postings for each explicit subquestion. No extra SQL or source reads.
export function clauseLeaders(rows, question, total, average, relevance) {
  const parts = question.split(/[?？;；]+/u).map(s => s.trim()).filter(s => terms(s).length >= 2);
  const leaders = new Set();
  if (parts.length >= 2 && parts.length <= 3) {
    for (const part of parts) {
      const scores = bm25(rows, part, total, average);
      // A heading can repeat a single identifier many times. Prefer a passage
      // that actually contains the complete technical phrase.
      const names = [...new Set(part.toLowerCase().match(/[a-z_$][a-z0-9_$]*(?:[-.][a-z0-9_$]+)*/g) ?? [])];
      let best = scores.indexOf(1);
      if (names.length >= 2) {
        const primary = rows[best]?.document_id;
        let max = 0;
        for (const [i,row] of rows.entries()) {
          const strength = relevance?.[i] ?? scores[i];
          if (row.document_id === primary && strength > max && names.every(name => Object.hasOwn(row.terms, name))) {
            best = i;
            max = strength;
          }
        }
      }
      if (best >= 0) leaders.add(best);
    }
  }
  return leaders;
}

export async function rank(workspace, ids, query, { sections = false, question = query } = {}) {
  if (typeof query !== "string" || !query.trim() || query.length > 3000)
    throw new RequestError("invalidKnowledge", 400);
  const needHeadings = sections || /前后|之前|安装步骤|先决条件|prerequisite|before|after/iu.test(question);
  const tokens = [...new Set(terms(query))].slice(0, 192);
  if (!tokens.length) return [];
  const { rows } = await database().query(
    `
    WITH stats AS (
      SELECT count(*)::int AS total,avg(length)::float8 AS avg FROM kb_blocks
        WHERE workspace_id=$1 AND collection_id=ANY($2)
    )
    SELECT b.collection_id,b.document_id,b.revision_id,b.ordinal,b.length,CASE WHEN $4 THEN b.heading END AS heading,stats.*,
      (SELECT jsonb_object_agg(k,v) FROM jsonb_each(b.terms) t(k,v) WHERE k=ANY($3)) AS terms
    FROM kb_blocks b CROSS JOIN stats JOIN kb_collections c ON c.id=b.collection_id
    WHERE b.workspace_id=$1 AND b.collection_id=ANY($2) AND c.enabled AND b.terms ?| $3
    ORDER BY b.collection_id,b.document_id,b.ordinal LIMIT 30001`,
    [workspace, ids, tokens, needHeadings]
  );
  if (rows.length > 30000) throw new RequestError("narrowQuery", 413);
  return rankRows(rows, query, { sections, question, needHeadings });
}

export function rankRows(rows, query, { sections, question, needHeadings }) {
  const tokens = [...new Set(terms(query))].slice(0, 192);
  const scores = bm25(rows, query, rows[0]?.total, rows[0]?.avg);
  const leaders = sections ? new Set() : clauseLeaders(rows, question, rows[0]?.total, rows[0]?.avg, scores);
  const normalized = sections && query.normalize("NFKC").toLowerCase();
  const setup = /前提|安装步骤|先决条件|安装.{0,8}后|prerequisite/iu.test(question);
  const comparison = needHeadings && !setup;
  const requested = tokens.filter(token => exceptionTerms.has(token));
  // SQL returns matching blocks in document order, before scoring. A gap
  // between ordinals must never be treated as an adjacent passage.
  function continues(i) {
    const prev = rows[i - 1], row = rows[i];
    return prev && prev.document_id === row.document_id && prev.ordinal + 1 === row.ordinal &&
      prev.heading === row.heading;
  }
  return rows
    .map(({ collection_id, document_id, revision_id, ordinal }, i) => ({
      collection_id,
      document_id,
      revision_id,
      ordinal,
      score: scores[i],
      ...(leaders.has(i) && { clause: true }),
      ...(needHeadings && setup && continues(i) && { setupPrevious: true }),
      ...(comparison && continues(i) && comparisonScope(question, rows[i].heading) && { comparePrevious: true }),
      ...(comparison && i + 1 < rows.length && continues(i + 1) && comparisonScope(question, rows[i].heading) &&
        { compareNext: true }),
      ...(sections && sectionMatch(rows[i].heading, normalized,
        continues(i) ? rows[i - 1].heading : undefined) && { section: true }),
      ...(sections && rows[i].heading?.includes(" / ") && continues(i) && !continues(i - 1) &&
        { followsOpening: true }),
      ...(requested.some(token => Object.hasOwn(rows[i].terms, token)) && { exception: true }),
    }))
    .sort((a, b) => b.score - a.score);
}

export async function search(workspace, id, query) {
  const c = await collection(workspace, id);
  if (!c.enabled) throw unavailable();
  const rows = await rank(workspace, [id], query);
  const hits = [];
  const invalid = new Set();
  for (const row of rows) {
    if (hits.length >= 24 || invalid.size >= 32) break;
    if (invalid.has(row.document_id)) continue;
    try {
      const {
        title,
        path,
        blocks: [b],
      } = await readBlocks(workspace, row);
      hits.push({ ...row, title, path, heading: b.heading, locator: b.locator, snippet: clip(b.body, 320) });
    } catch (error) {
      if (error instanceof RequestError || ["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code))
        invalid.add(row.document_id);
      else throw error;
    }
  }
  return { hits, stale: invalid.size };
}

// Only the interactive reader may access images. Pi and Wiki receive text.
export async function previewBlock(workspace, ref) {
  const result = await readBlocks(workspace, ref, 1);
  const target = result.blocks.find((b) => b.ordinal === ref.ordinal);
  const page = target.locator.page ?? target.locator.slide;
  if (page) {
    const {
      rows: [image],
    } = await database().query(
      `SELECT jpeg FROM kb_images
      WHERE workspace_id=$1 AND collection_id=$2 AND document_id=$3 AND revision_id=$4 AND page=$5`,
      [workspace, ref.collection_id, ref.document_id, ref.revision_id, page]
    );
    if (!image) throw unavailable();
    result.jpeg = image.jpeg.toString("base64");
  }
  return { ...result, ordinal: ref.ordinal };
}
