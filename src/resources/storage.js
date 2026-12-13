import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkGrowth, resourcePolicy } from "./limits.js";

export async function fileSize(path) {
  const info = await lstat(/* turbopackIgnore: true */ path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  return info?.isFile() ? info.size : 0;
}

export async function storedBytes(path) {
  const info = await lstat(/* turbopackIgnore: true */ path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isFile()) return info.size;
  if (!info?.isDirectory()) return 0;
  let bytes = 0;
  for (const name of await readdir(/* turbopackIgnore: true */ path)) {
    if (name !== ".git") bytes += await storedBytes(join(path, name));
  }
  return bytes;
}

export async function workspaceStorage(workspace) {
  const data = resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");
  const artifacts = resolve(/* turbopackIgnore: true */ process.env.P1_ARTIFACT_DIR || join(data, "artifacts"));
  const [files, projects, published, images, memories, knowledge] = await Promise.all([
    storedBytes(join(data, "files", workspace)), storedBytes(join(data, "projects", workspace)),
    storedBytes(join(artifacts, workspace)), storedBytes(join(data, "chat-images", workspace)), storedBytes(join(data, "memories", workspace)),
    storedBytes(join(data, "knowledge", workspace)),
  ]);
  return { files, projects, artifacts: published, images, memories, knowledge, bytes: files + projects + published + images + memories + knowledge };
}

// Keep the lock through promotion on the shared volumes. Stat the volumes for
// existing files and interrupted writes, including files that predate the quota.
export async function lockStorageWrites(client, workspace, shared = false) {
  await client.query("SELECT pg_advisory_xact_lock_shared(421809)");
  await client.query(shared
    ? "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))"
    : "SELECT pg_advisory_xact_lock(hashtextextended($1,421809))", [workspace]);
}

export async function lockStorage(client, workspace) {
  await lockStorageWrites(client, workspace);
  const limit = (await resourcePolicy(client)).storageBytes;
  if (limit == null) return null;
  const { rows: [usage] } = await client.query(
    `SELECT coalesce(sum(bytes),0) AS indexed FROM (
      SELECT bytes FROM kb_documents WHERE workspace_id=$1 UNION ALL
      SELECT bytes FROM kb_pages WHERE workspace_id=$1 UNION ALL
      SELECT bytes FROM kb_annotations WHERE workspace_id=$1) derived`, [workspace]);
  return limit - Number(usage.indexed);
}

export async function allowGrowth(workspace, limit, delta) {
  if (limit != null && delta > 0) checkGrowth((await workspaceStorage(workspace)).bytes, delta, limit);
}
