import { RequestError } from "../workbench/request.js";

// Respect UTF-16 field limits without leaving half of a surrogate pair in JSONB.
export function clip(text, limit) {
  const prefix = text.slice(0, limit);
  return prefix.replace(/[\uD800-\uDBFF]$/u, "").toWellFormed();
}

// Keep paths and identifiers intact as well as their searchable components.
export function terms(text) {
  const words = [];
  for (const [token] of text
    .normalize("NFKC")
    .toLowerCase()
    .matchAll(/[\p{Script=Han}]+|[a-z0-9_$]+(?:[.\-/][a-z0-9_$]+)*/gu)) {
    if (/\p{Script=Han}/u.test(token)) {
      const chars = Array.from(token);
      if (chars.length === 1) words.push(token);
      for (let i = 1; i < chars.length; i++) words.push(chars[i - 1] + chars[i]);
    } else {
      if (token.length <= 180) words.push(token);
      if (/[.\-/]/u.test(token)) words.push(...token.split(/[.\-/]/u).filter((t) => t.length <= 180));
    }
  }
  return words;
}

export function posting(text) {
  const counts = Object.create(null);
  const tokens = terms(text);
  for (const token of tokens) counts[token] = (counts[token] ?? 0) + 1;
  return { terms: counts, length: tokens.length };
}

export function markdown(bytes, path) {
  if (bytes.includes(0)) throw new RequestError("invalidEncoding", 400);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new RequestError("invalidEncoding", 400);
  }
  if (text.startsWith("<!-- W7-derived -->")) throw new RequestError("derivedWiki",400);
  if (text.length > 4_000_000) throw new RequestError("tooMuchText", 413);
  const blocks = [];
  const stack = [];
  let title;
  let fence;
  let lines = [];
  let size = 0;
  let start;
  function flush(end) {
    const body = lines.join("\n");
    if (body.trim())
      blocks.push({ heading: stack.filter(Boolean).join(" / "), body, locator: { kind: "lines", start, end } });
    if (blocks.length > 8192) throw new RequestError("tooManyBlocks", 413);
    lines = [];
    size = 0;
  }
  if ((text.match(/\n|\r(?!\n)/gu)?.length ?? 0) > 200000) throw new RequestError("tooManyLines", 413);
  const source = text.split(/\r\n?|\n/u);
  if (source.at(-1) === "") source.pop();
  for (const [i, line] of source.entries()) {
    if (line.length > 65536) throw new RequestError("lineTooLong", 413);
    const heading = !fence && /^ {0,3}(#{1,6})\s+(.+)/u.exec(line);
    const mark = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (heading || (size >= 150 && size + line.length > 440)) flush(i);
    if (heading) {
      stack.length = heading[1].length - 1;
      stack.push(clip(heading[2].trim(), 180));
      title ??= stack.at(-1);
    }
    if (mark && !fence) fence = mark;
    else if (mark?.startsWith(fence)) fence = null;
    if (!lines.length) start = i + 1;
    lines.push(line);
    size += line.length + 1;
  }
  flush(source.length);
  return { title: title || path.split("/").at(-1), blocks };
}

// Keep a maximum-length inventory phrase searchable across a new boundary.
// Count overlapping windows only once per original block during inspection.
function* windows(block) {
  if (Buffer.byteLength(block.body) <= 4096) {
    yield block;
    return;
  }
  const chars = Array.from(block.body);
  let line = block.locator.start;
  for (let start = 0; start < chars.length;) {
    let end = start, boundary = start, bytes = 0;
    while (end < chars.length && (bytes += Buffer.byteLength(chars[end])) <= 4096) {
      if (/[。！？.!?\n]/u.test(chars[end])) boundary = end + 1;
      end++;
    }
    if (end < chars.length && boundary - start >= (end - start) * 0.75) end = boundary;
    const body = chars.slice(start,end).join("");
    const locator = block.locator.kind === "lines"
      ? { kind: "lines", start: line, end: line + (body.match(/\n/g)?.length ?? 0) }
      : block.locator;
    yield { ...block, body, locator };
    if (end === chars.length) break;
    const next = end - 159;
    if (line) line += chars.slice(start,next).filter((c) => c === "\n").length;
    start = next;
  }
}

export function postings(parsed, path) {
  if (!parsed.blocks.length) throw new RequestError("emptyDocument", 400);
  const blocks = [];
  let bytes = 0;
  for (const [origin, original] of parsed.blocks.entries()) {
    for (const block of windows(original)) {
      if (blocks.length >= 8192) throw new RequestError("tooManyBlocks", 413);
      const header = (parsed.title + " " + block.heading + " ").repeat(2);
      const entry = { ...block, origin, ordinal: blocks.length, ...posting(header + path + " " + block.body) };
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (bytes > 24 * 1024 ** 2) throw new RequestError("indexTooLarge", 413);
      blocks.push(entry);
    }
  }
  return { blocks, bytes };
}

// df comes from matching postings; count and average include non-matching blocks.
export function bm25(rows, query, count, average) {
  const tokens = [...new Set(terms(query))].slice(0, 192);
  const weights = tokens.map((term) => {
    const df = rows.reduce((n, row) => n + Number(Object.hasOwn(row.terms, term)), 0);
    return [term, Math.log((count + 1) / (df + 0.5))];
  });
  let peak = 0;
  const scores = rows.map((row) => {
    let score = 0;
    const k = 1.3 * (0.45 + (0.55 * row.length) / (average || 1));
    for (const [term, idf] of weights) {
      const n = Object.hasOwn(row.terms, term) ? row.terms[term] : 0;
      if (n) score += (idf * 2.3 * n) / (n + k);
    }
    peak = Math.max(peak, score);
    return score;
  });
  return scores.map((value) => value / (peak || 1));
}
