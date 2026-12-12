import { modelProfile } from "../agent-runtime/pi-session.js";
import { memoryEndpoint } from "../capabilities/memory-settings.js";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { models } from "../agent-runtime/model-options.js";
import { database, transaction } from "../database/client.js";
import { allowGrowth, lockStorage } from "../resources/storage.js";
import { directoryParts, inDirectory, projectPath, readProjectBytes } from "../workbench/projects/files.js";
import { getProject, mainBlob, mainTree, projectFileRoot } from "../workbench/projects/projects.js";
import { RequestError, uuid } from "../workbench/request.js";
import { workspaceUploadBytes } from "../workbench/workspaces/files.js";
import { fileIdentity, snapshotLocalSource } from "./local-source.js";
import { wake } from "./jobs.js";

export const indexEnabled = () => process.env.W7_INDEX !== "off";
export const unavailable = () => new RequestError("knowledgeSourceUnavailable", 404);
const invalid = () => new RequestError("invalidKnowledge", 400);
const conflict = () => new RequestError("knowledgeSourceConflict", 409);
const digest = (values) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const sorted = (values) => [...new Set(values)].sort();
// Indexing progress is unrelated to the settings a user opened for editing.
function settingsVersion(c) {
  return digest([c.id, c.name, c.enabled, c.access_version, sorted(c.bindings),
    sorted(c.models).map((m) => [m, c.endpoints[m]])]);
}
const blocked = (part) =>
  part.startsWith(".") || part.startsWith("~") || ["node_modules", "dist", "__pycache__"].includes(part);
const formats = new Set([".md", ".docx", ".doc", ".pptx", ".ppt", ".pdf"]);

function validate(path) {
  const parts = projectPath(path);
  if (parts.some(blocked)) throw invalid();
  return parts;
}

export async function collection(workspace, id, client = database(), lock = false) {
  if (!indexEnabled() || !uuid.test(id)) throw unavailable();
  const {
    rows: [item],
  } = await client.query(
    `SELECT * FROM kb_collections
    WHERE workspace_id=$1 AND id=$2 ${lock ? "FOR UPDATE" : ""}`,
    [workspace, id]
  );
  if (!item) throw unavailable();
  return item;
}

export async function collections(workspace) {
  if (!indexEnabled()) return [];
  const destinations = Object.fromEntries(
    models.map((m) => {
      const profile = modelProfile(m);
      return [m, { origin: new URL(profile.baseUrl).origin, model: profile.id, hash: memoryEndpoint(m) }];
    })
  );
  return (
    await database().query(
      `SELECT c.*, j.total,j.processed,j.error,j.checked_at,
    j.lease IS NOT NULL AS running, j.completed<>j.requested AS pending,
    ARRAY(SELECT project_id FROM kb_bindings b WHERE (b.workspace_id,b.collection_id)=(c.workspace_id,c.id)) AS bindings,
    (SELECT count(*)::int FROM kb_documents d WHERE (d.workspace_id,d.collection_id)=(c.workspace_id,c.id)
      AND state IN ('ready','partial')) AS ready
    FROM kb_collections c JOIN kb_jobs j ON (j.workspace_id,j.collection_id)=(c.workspace_id,c.id)
    WHERE c.workspace_id=$1 ORDER BY c.created_at,c.id`,
      [workspace]
    )
  ).rows.map((item) => ({ ...item, settingsVersion: settingsVersion(item), destinations }));
}

async function source(c, client = database()) {
  if (!uuid.test(c.workspace_id)) throw unavailable();
  if (c.project_id) {
    const project = await getProject(client, c.workspace_id, c.project_id);
    return { project, root: projectFileRoot(project, null) };
  }
  const root = resolve(
    /* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data",
    "knowledge",
    c.workspace_id
  );
  await mkdir(root, { recursive: true, mode: 0o700 });
  return { root };
}

function classify(path, size) {
  if (!formats.has(extname(path).toLowerCase())) return "unsupported";
  if (size > workspaceUploadBytes) return "fileTooLarge";
  return null;
}

export async function inventory(c, client = database()) {
  const { root, project } = await source(c, client);
  const files = [];
  let visited = 0;
  const count = () => {
    if (++visited > 4096) throw new RequestError("projectTreeTooLarge", 413);
  };
  if (c.directory) validate(c.directory);
  if (project?.git) {
    for (const entry of await mainTree(project, c.directory)) {
      count();
      if (c.directory && !entry.path.startsWith(c.directory + "/")) continue;
      try {
        validate(entry.path);
      } catch {
        continue;
      }
      files.push({ ...entry, issue: classify(entry.path, entry.size) });
    }
  } else {
    async function walk(folder) {
      const children = await inDirectory(root, directoryParts(folder), (dir) =>
        readdir(dir, { withFileTypes: true })
      );
      for (const child of children) {
        count();
        const path = folder ? folder + "/" + child.name : child.name;
        if (blocked(child.name)) continue;
        let parts;
        try {
          parts = validate(path);
        } catch {
          files.push({ path, issue: "invalidProjectPath", size: 0 });
          continue;
        }
        if (child.isDirectory()) await walk(path);
        else if (child.isFile()) {
          const leaf = parts.pop();
          const info = await inDirectory(root, parts, (dir) => lstat(join(dir, leaf), { bigint: true }));
          const size = Number(info.size);
          const issue = info.isFile() && info.nlink === 1n ? classify(path, size) : "fileForbidden";
          files.push({ path, size, issue,
            ...(issue && issue !== "fileForbidden" && !project && { identity: fileIdentity(info) }) });
        }
      }
    }
    await walk(c.directory);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export async function snapshot(c, doc, client = database()) {
  const { root, project } = await source(c, client);
  const path = doc.path;
  validate(path);
  if (c.directory && !path.startsWith(c.directory + "/")) throw unavailable();
  const version = {
    workspaceId: c.workspace_id,
    projectId: c.project_id,
    rootId: c.project_id ?? c.workspace_id,
    collectionId: c.id,
    documentId: doc.id,
    revisionId: doc.revision_id,
    accessVersion: c.access_version,
    path,
  };
  if (!project?.git) return snapshotLocalSource(() => ({ ...version, root }));
  const [entry] = await mainTree(project, path);
  if (!entry || entry.path !== path || classify(path, entry.size)) throw unavailable();
  const bytes = await mainBlob(project, entry.blob);
  return {
    bytes,
    version: {
      ...version,
      identity: entry.blob,
      commit: entry.commit,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

export function sameSource(a, b) {
  // Authorization is checked separately. Changing grants or an unrelated Git
  // file does not change the parsed contents of this revision.
  const content = (v) => ({ ...v, commit: null, accessVersion: null });
  return a && b && isDeepStrictEqual(content(a), content(b));
}

export async function liveSource(c, doc, client = database()) {
  const result = await snapshot(c, doc, client);
  const current = await collection(c.workspace_id, c.id, client);
  if (!current.enabled || current.access_version !== c.access_version || !sameSource(result.version, doc.version))
    throw unavailable();
  return result.bytes;
}

export async function preview(workspace, { projectId = null, directory = "" }) {
  if (!indexEnabled() || (projectId !== null && !uuid.test(projectId)) || typeof directory !== "string")
    throw invalid();
  return (await inventory({ workspace_id: workspace, project_id: projectId, directory }))
    .map(({ path, size, issue }) => ({ path, size, issue }));
}

export async function createCollection(workspace, { name, projectId = null, directory = "" }) {
  if (
    !indexEnabled() ||
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 100 ||
    typeof directory !== "string" ||
    (projectId !== null && !uuid.test(projectId))
  )
    throw invalid();
  if (directory) validate(directory);
  const id = randomUUID();
  return transaction(database(), async (client) => {
    const path = projectId ? directory : directory || id;
    const {
      rows: [c],
    } = await client.query(
      `INSERT INTO kb_collections(workspace_id,id,project_id,name,directory)
      VALUES($1,$2,$3,$4,$5) RETURNING *`,
      [workspace, id, projectId, name.trim(), path]
    );
    if (!projectId) {
      const { root } = await source(c, client);
      await inDirectory(root, validate(path), () => {}, true);
    }
    await inventory(c, client);
    await client.query("INSERT INTO kb_jobs(workspace_id,collection_id) VALUES($1,$2)", [workspace, id]);
    return { id };
  });
}

export async function changeCollection(workspace, id, action, input) {
  return transaction(database(), async (client) => {
    const c = await collection(workspace, id, client, true);
    if (action === "remove") {
      await client.query("DELETE FROM kb_collections WHERE id=$1", [id]);
      return { ok: true };
    }
    if (action === "settings") {
      const { name, enabled, models: allowed, bindings } = input;
      if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 100 ||
        typeof enabled !== "boolean" ||
        !Array.isArray(allowed) ||
        allowed.some((m) => !models.includes(m)) ||
        !Array.isArray(bindings) ||
        bindings.length > 200 ||
        (c.project_id && bindings.length)
      )
        throw invalid();
      const { rows } = await client.query("SELECT project_id FROM kb_bindings WHERE collection_id=$1", [id]);
      const prior = sorted(rows.map((b) => b.project_id));
      const next = sorted(bindings);
      const grants = sorted(allowed);
      const endpoints = Object.fromEntries(grants.map((m) => [m, memoryEndpoint(m)]));
      if (input.settingsVersion !== settingsVersion({ ...c, bindings: prior }) ||
          grants.some((m) => input.endpoints?.[m] !== endpoints[m]))
        throw new RequestError("knowledgeSettingsConflict", 409);
      if (enabled === c.enabled && isDeepStrictEqual(grants, sorted(c.models)) &&
          isDeepStrictEqual(endpoints, c.endpoints) && isDeepStrictEqual(next, prior)) {
        if (name.trim() !== c.name)
          await client.query("UPDATE kb_collections SET name=$2 WHERE id=$1", [id, name.trim()]);
        return { ok: true };
      }
      for (const project of next) await getProject(client, workspace, project);
      await client.query("DELETE FROM kb_bindings WHERE collection_id=$1", [id]);
      await client.query(
        `INSERT INTO kb_bindings(workspace_id,collection_id,project_id)
        SELECT $1,$2,unnest($3::uuid[]) ON CONFLICT DO NOTHING`,
        [workspace, id, next]
      );
      await client.query(
        `UPDATE kb_collections SET name=$2, enabled=$3, models=$4, endpoints=$5,
        access_version=access_version+1 WHERE id=$1`,
        [id, name.trim(), enabled, grants, endpoints]
      );
    } else if (action !== "sync") throw invalid();
    await client.query("UPDATE kb_jobs SET requested=requested+1,due=now(),error=NULL WHERE collection_id=$1", [id]);
    return { ok: true };
  });
}

// Bind confirmation to the actual personal file, even when the index lags.
// Skipped files (e.g. above the size limit) only have filesystem identity.
export function sourceToken(id, path, version) {
  return version?.identity ? digest([id, path, version.identity, version.sha256]) : null;
}

async function currentToken(id, root, path, target, info) {
  const identity = fileIdentity(info);
  if (classify(path, Number(info.size))) return sourceToken(id, path, { identity });
  const bytes = await readProjectBytes(root, path, workspaceUploadBytes);
  if (identity !== fileIdentity(await lstat(target, { bigint: true }))) throw conflict();
  return sourceToken(id, path, { identity, sha256: createHash("sha256").update(bytes).digest("hex") });
}

export async function replacementTarget(workspace, id, path) {
  const c = await collection(workspace, id);
  if (c.project_id || !c.enabled) throw unavailable();
  if (typeof path !== "string" || !path) throw invalid();
  const full = c.directory + "/" + path;
  const parts = validate(full);
  const leaf = parts.pop();
  const { root } = await source(c);
  return inDirectory(root, parts, async (dir) => {
    const target = join(dir, leaf);
    const info = await lstat(target, { bigint: true });
    return { token: await currentToken(id, root, full, target, info), size: Number(info.size), modified: info.mtime };
  });
}

export async function writeSource(workspace, id, path, bytes, expected = null) {
  return transaction(database(), async (client) => {
    const limit = await lockStorage(client, workspace);
    const c = await collection(workspace, id, client, true);
    if (c.project_id || !c.enabled) throw unavailable();
    if (typeof path !== "string" || !path) throw invalid();
    const parts = validate(c.directory + "/" + path);
    const leaf = parts.pop();
    if (bytes && classify(leaf, bytes.length)) throw new RequestError(classify(leaf, bytes.length), 400);
    const { root } = await source(c, client);
    const changing = !bytes || expected !== null;
    if (changing && (typeof expected !== "string" || !/^[a-f0-9]{64}$/u.test(expected))) throw conflict();
    await inDirectory(
      root,
      parts,
      async (dir) => {
        const target = join(dir, leaf);
        const old = await lstat(target, { bigint: true }).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        if (old && !changing) throw new RequestError("fileExists", 409);
        if (changing && (!old || expected !== await currentToken(id, root, c.directory + "/" + path, target, old)))
          throw conflict();
        if (!bytes) return unlink(target);
        await allowGrowth(workspace, limit, bytes.length - Number(old?.size ?? 0));
        const temporary = join(dir, ".upload-" + randomUUID());
        try {
          await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
          if (old && fileIdentity(await lstat(target, { bigint: true })) !== fileIdentity(old)) throw conflict();
          await rename(temporary, target);
        } finally {
          await rm(temporary, { force: true });
        }
      },
      !changing
    );
    await wake(client, workspace);
    return { ok: true };
  });
}
