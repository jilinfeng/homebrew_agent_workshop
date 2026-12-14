import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { entryName, readMemoryFile } from "./memory-files.js";

// Only the foreground path can reuse an immutable, hash-verified document.
// The caller must have just obtained the authorized, unexpired DB pointers
// under the workspace lock. This cache never supplies a list of visible IDs.
const documents = new Map();
const pending = new Map();
const lifetime = 30_000;
let bytes = 0,
  sweep;

function discard(key) {
  const entry = documents.get(key);
  if (entry) {
    documents.delete(key);
    bytes -= entry.size;
  }
}

function trim() {
  const now = performance.now();
  for (const [key, entry] of documents) {
    if (entry.expires > now && documents.size <= 2048 && bytes <= 8 * 1024 * 1024) break;
    discard(key);
  }
  if (!documents.size) {
    clearInterval(sweep);
    sweep = undefined;
  }
}

function unchanged(a, b) {
  return (
    b.isFile() &&
    b.nlink === 1n &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.mode === b.mode
  );
}

async function verified(dir, row, key) {
  const cached = documents.get(key);
  if (cached) {
    if (cached.expires > performance.now()) {
      const stat = await lstat(join(dir, "entries", entryName(row)), { bigint: true });
      if (unchanged(cached.stat, stat)) return cached.item;
    }
    discard(key);
  }
  let stat;
  const file = await readMemoryFile(dir, row, (info) => {
    stat = info;
  });
  // Do not cache lifecycle metadata, evidence arrays or mutable run state.
  const { id, revision, hash, projectId, kind, locked, title, summary, content } = file;
  const item = Object.freeze({ id, revision, hash, projectId, kind, locked, title, summary, content });
  // Avoid trusting a whole-second filesystem clock for rapid rewrites.
  if (stat.ctimeNs % 1000000000n === 0n && stat.mtimeNs % 1000000000n === 0n) return item;
  const size = Number(stat.size);
  documents.set(key, { item, stat, size, expires: performance.now() + lifetime });
  bytes += size;
  sweep ??= setInterval(trim, 5000).unref();
  trim();
  return item;
}

export function readRecallFile(dir, row, version) {
  const key = JSON.stringify([
    dir,
    version,
    row.projectId,
    row.id,
    row.revision,
    row.hash,
    row.kind,
    row.locked,
  ]);
  let reading = pending.get(key);
  if (!reading) {
    reading = verified(dir, row, key).finally(() => pending.delete(key));
    pending.set(key, reading);
  }
  return reading;
}

// Concurrent readers can arrive several file batches apart. Join only
// identical, freshly authorized pointer lists while validation is in flight.
const groups = new Map();
export function readRecallFiles(dir, rows, version, deadline) {
  const key = JSON.stringify([dir, version, rows]);
  const current = groups.get(key);
  if (current) {
    current.deadline = Math.max(current.deadline, deadline);
    return current.result;
  }
  const group = { deadline };
  async function load() {
    const items = [];
    for (let i = 0; i < rows.length; i += 4) {
      if (performance.now() >= group.deadline) throw new Error("Memory recall deadline");
      items.push(
        ...(await Promise.all(rows.slice(i, i + 4).map((row) => readRecallFile(dir, row, version))))
      );
    }
    return Object.freeze(items);
  }
  group.result = load().finally(() => groups.delete(key));
  groups.set(key, group);
  return group.result;
}
