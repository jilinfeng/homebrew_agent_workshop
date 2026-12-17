import { createHash } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { database, transaction } from "../database/client.js";
import { uuid } from "../workbench/request.js";
import { fileKinds } from "./retention.js";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = error => {
  if (error.code !== "ENOENT") throw error;
};

// Only descend into application-owned directory shapes. Never accept paths from a request.
async function* files(workspace, kind, refs) {
  if (!uuid.test(workspace)) throw new Error("Invalid workspace");
  const data = resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data");
  const root = kind === "artifacts"
    ? resolve(/* turbopackIgnore: true */ process.env.P1_ARTIFACT_DIR || join(data,"artifacts"))
    : join(data, kind === "images" ? "chat-images" : "pi");
  const base = join(root,workspace);
  const protectedDirs = new Set(refs.map(path => path.split("/").slice(0,4).join("/")));
  const referenced = new Set(refs);
  async function* walk(dir, parts, shape) {
    if (!(await lstat(/* turbopackIgnore: true */ dir).catch(missing))?.isDirectory()) return;
    const [pattern,...rest] = shape;
    const names = (await readdir(/* turbopackIgnore: true */ dir)).sort();
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const path = join(dir,name);
      const keys = [...parts,name];
      if (rest.length) {
        if (kind === "runtime" && keys.length === 2 && protectedDirs.has(["pi",workspace,...keys].join("/"))) continue;
        yield* walk(path,keys,rest);
      } else if (!referenced.has(name)) {
        const revision = await identity(path);
        if (revision) yield { id:hash(keys), path, ...revision };
      }
    }
  }
  if (!(await lstat(/* turbopackIgnore: true */ root).catch(missing))?.isDirectory()) return;
  if (kind === "images") yield* walk(base,[],[/^[0-9a-f]{64}$/]);
  if (kind === "artifacts") {
    yield* walk(base,[],[uuid,uuid]);
    yield* walk(base,[],[/^automation$/,uuid,uuid]);
  }
  if (kind === "runtime") {
    yield* walk(base,[],[uuid,uuid,/^sessions$/,/^[A-Za-z0-9_.-]+\.jsonl$/]);
    yield* walk(base,[],[uuid,uuid,/^[0-9a-f-]{36}(?:\.result)?\.jsonl$/]);
  }
}

async function identity(path) {
  const stat = await lstat(/* turbopackIgnore: true */ path,{bigint:true}).catch(missing);
  if (!stat?.isFile() || stat.nlink !== 1n) return;
  return { bytes:Number(stat.size), time:Number(stat.mtimeMs), revision:[stat.ino,stat.ctimeNs,stat.mtimeNs,stat.size].join("/") };
}

export async function cleanupPlan(workspace, kind, snapshot) {
  const { items, refs, cutoff, version } = snapshot;
  if (fileKinds.includes(kind)) {
    for await (const file of files(workspace,kind,refs)) {
      if (file.time < cutoff) items.push(file);
      if (items.length > 100) break;
    }
  }
  const selected = items.slice(0,100);
  const digest = !fileKinds.includes(kind) ? snapshot.fingerprint : hash([workspace,kind,version,cutoff,selected.map(({id,revision,bytes})=>[id,revision,bytes])]);
  return { selected, digest, more:items.length > 100, bytes:selected.reduce((sum,item)=>sum+item.bytes,0) };
}

export async function processCleanup(pool = database()) {
  return transaction(pool, async client => {
    const { rows:[{job}] } = await client.query("SELECT workbench_scope.claim_cleanup() AS job");
    if (!job) return;
    const { id, workspace_id:workspace, kind, snapshot } = job;
    let removed = 0, bytes = 0;
    const finish = (outcome, manifest = []) => client.query(
      "SELECT workbench_scope.finish_cleanup($1,$2,$3,$4,$5)", [id,outcome,JSON.stringify(manifest),removed,bytes]);
    if (job.interrupted) return finish("interrupted");
    if (!snapshot || snapshot.busy || snapshot.version !== job.version) return finish("stale");
    let plan;
    try {
      plan = await cleanupPlan(workspace,kind,snapshot);
      if (plan.digest !== job.digest || !plan.selected.length) return finish("stale");
      if (fileKinds.includes(kind)) {
        // The second connection commits before any filesystem side effect. After
        // a crash, a future claim must report uncertainty, never repeat unlink.
        const { rows:[{started}] } = await pool.query(
          "SELECT workbench_scope.begin_file_cleanup($1) AS started", [id]);
        if (!started) return finish("stale");
        for (const item of plan.selected) {
          // Abort if the storage lock was lost or the confirmation expired.
          const { rows:[{valid}] } = await client.query(
            "SELECT clock_timestamp() < $1::timestamptz + interval '10 minutes' AS valid", [job.previewed]);
          if (!valid || (await identity(item.path))?.revision !== item.revision) return finish("stale");
          await unlink(item.path);
          removed++;
          bytes += item.bytes;
        }
      }
    } catch (error) {
      console.error("Cleanup scan or unlink failed", id, error.code || error.name);
      return finish("failed");
    }
    if (fileKinds.includes(kind)) return finish("completed");
    await client.query("SAVEPOINT cleanup_rows");
    try {
      removed = plan.selected.length;
      bytes = plan.bytes;
      await finish("completed",snapshot.items);
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT cleanup_rows");
      removed = bytes = 0;
      console.error("Cleanup transaction stopped", id, error.code || error.name);
      await finish(error.code === "40001" ? "stale" : "failed");
    }
  });
}
