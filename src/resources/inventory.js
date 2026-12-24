import { join, resolve } from "node:path";
import { database } from "../database/client.js";
import { storedBytes, workspaceStorage } from "./storage.js";

const fields = ["files", "projects", "artifacts", "images", "memories", "knowledge", "pi",
  "indexed", "sessions", "runs", "events", "traces"];

export function summarize(sizes, limit = null) {
  const data = Object.fromEntries(fields.map(key => [key, sizes[key] ?? 0]));
  const { files, projects, artifacts, images, memories, knowledge, pi, indexed, sessions, runs, events, traces } = data;
  const bytes = files + projects + artifacts + images + memories + knowledge;
  const quota = bytes + indexed;
  const records = sessions + runs + events + traces;
  return { ...data, bytes, quota, limit, records, total: quota + pi + records };
}

async function measure({ id, stats }) {
  const root = resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");
  const files = await workspaceStorage(id);
  const pi = await storedBytes(join(root, "pi", id));
  return summarize({ ...stats, ...files, pi }, stats.limit);
}

async function inventory(token, workspace) {
  const { rows } = await database().query("SELECT * FROM workbench_admin.storage_inventory($1,$2)", [token, workspace]);
  return rows;
}

export async function storageDetail(workspace, token = null) {
  const [row] = await inventory(token, workspace);
  if (!workspace || row?.id !== workspace.toLowerCase()) throw new Error("Missing workspace");
  return measure(row);
}

export function rankStorage(items) {
  const sums = {};
  let full = 0;
  for (const { storage } of items) {
    for (const key of fields) sums[key] = (sums[key] ?? 0) + storage[key];
    if (storage.limit != null && storage.quota >= storage.limit) full++;
  }
  items.sort((a, b) => b.storage.total - a.storage.total || a.id.localeCompare(b.id));
  return { items, full, storage: summarize(sums) };
}

export async function storageRanking({ token }) {
  const rows = await inventory(token, null);
  const items = [];
  // Scan one workspace at a time. Never publish an incomplete ranking.
  for (const row of rows) {
    items.push({ id: row.id, email: row.email, storage: await measure(row) });
  }
  return rankStorage(items);
}
