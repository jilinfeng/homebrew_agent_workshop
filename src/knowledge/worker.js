import { inspectBatch } from "./inspection.js";
import { randomUUID } from "node:crypto";
import { parseFile, parserVersion } from "./parser.js";
import { setTimeout as delay } from "node:timers/promises";
import { database, rawDatabase, transaction, withDatabaseScope } from "../database/client.js";
import { allowGrowth, lockStorage } from "../resources/storage.js";
import { RequestError } from "../workbench/request.js";
import { collection, indexEnabled, inventory, sameSource, snapshot } from "./catalog.js";
import { postings } from "./index.js";

const interrupted = () => new RequestError("knowledgeInterrupted", 409);

async function progress(job, total, processed) {
  const { rowCount } = await database().query(
    `UPDATE kb_jobs SET expires=now()+interval '90 seconds',
    total=$3, processed=$4 WHERE collection_id=$1 AND lease=$2 AND expires>now()`,
    [job.collection_id, job.lease, total, processed]
  );
  if (!rowCount) throw interrupted();
}

async function publish(job, c, old, doc, blocks = []) {
  await transaction(database(), async (client) => {
    const limit = await lockStorage(client, c.workspace_id);
    const current = await collection(c.workspace_id, c.id, client, true);
    if (!current.enabled || current.access_version !== c.access_version) throw interrupted();
    const { rowCount } = await client.query(
      `SELECT FROM kb_jobs WHERE collection_id=$1 AND lease=$2
      AND expires>now() FOR UPDATE`,
      [c.id, job.lease]
    );
    if (!rowCount) throw interrupted();
    if (doc?.version?.sha256 && !sameSource((await snapshot(current, doc, client)).version, doc.version)) throw interrupted();
    if (old)
      await client.query("DELETE FROM kb_documents WHERE collection_id=$1 AND revision_id=$2", [
        c.id,
        old.revision_id,
      ]);
    if (doc) {
      await allowGrowth(c.workspace_id, limit, doc.bytes - Number(old?.bytes ?? 0));
      const key = [c.workspace_id, c.id, doc.id, doc.revision_id];
      await client.query(
        `INSERT INTO kb_documents(workspace_id,collection_id,id,revision_id,path,size,title,
        version,parser,state,issue,bytes,coverage) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          ...key,
          doc.path,
          doc.size,
          doc.title,
          doc.version,
          parserVersion(doc.path),
          doc.state,
          doc.issue,
          doc.bytes,
          doc.coverage ?? {},
        ]
      );
      if (blocks.length && doc.images?.length)
        await client.query(
          `INSERT INTO kb_images SELECT $1,$2,$3,$4,page,decode(jpeg,'base64')
          FROM jsonb_to_recordset($5::jsonb) AS t(page integer,jpeg text)`,
          [...key, JSON.stringify(doc.images)]
        );
      if (blocks.length)
        await client.query(
          `INSERT INTO kb_blocks
        SELECT $1,$2,$3,$4,ordinal,heading,body,locator,terms,length,origin FROM jsonb_to_recordset($5::jsonb)
        AS t(ordinal integer,heading text,body text,locator jsonb,terms jsonb,length integer,origin integer)`,
          [...key, JSON.stringify(blocks)]
        );
    }
    await client.query("UPDATE kb_collections SET generation=generation+1 WHERE id=$1", [c.id]);
  });
}

async function indexOne(job, c, old, file, signal) {
  const doc = {
    id: old?.id ?? randomUUID(),
    revision_id: old?.revision_id ?? randomUUID(),
    title: file.path.split("/").at(-1),
    path: file.path,
    size: file.size,
    state: "skipped",
    issue: file.issue,
    bytes: 0,
  };
  if (file.issue && old?.issue === file.issue && Number(old.size) === file.size &&
      file.identity === old.version?.identity) return;
  if (file.identity) doc.version = { identity: file.identity };
  let blocks = [];
  if (!file.issue) {
    try {
      const { bytes, version } = await snapshot(c, doc);
      if (
        old?.parser === parserVersion(doc.path) &&
        sameSource(old.version, version) &&
        (["ready", "partial"].includes(old.state) ||
          ["convertLegacy", "invalidDocument", "emptyDocument"].includes(old.issue))
      )
        return;
      doc.version = version;
      doc.size = bytes.length;
      const parsed = await parseFile(bytes, doc.path, signal);
      const result = postings(parsed, doc.path);
      doc.title = parsed.title;
      blocks = result.blocks;
      doc.bytes = result.bytes + (parsed.imageBytes ?? 0);
      doc.images = parsed.images;
      doc.coverage = parsed.coverage;
      doc.issue = parsed.issue;
      doc.state = doc.issue ? "partial" : "ready";
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      doc.issue = error.message;
      doc.state = "failed";
    }
  }
  if (signal.aborted) throw interrupted();
  doc.revision_id = randomUUID();
  if (doc.version) doc.version.revisionId = doc.revision_id;
  try {
    await publish(job, c, old, doc, blocks);
  } catch (error) {
    // Only isolate malformed document text/JSON. Retry infrastructure failures at job level.
    const malformed = blocks.length && ["22P02", "22021", "22P05"].includes(error.code);
    if (!malformed && error.message !== "resourceStorageFull") throw error;
    await publish(job, c, old, {
      ...doc, state: "failed", bytes: 0, issue: malformed ? "invalidDocument" : error.message,
      ...(malformed && { title: file.path.split("/").at(-1), coverage: {} }),
    });
  }
}

async function scan(job, signal) {
  const c = await collection(job.workspace_id, job.collection_id);
  if (!c.enabled) throw interrupted();
  const files = await inventory(c);
  const { rows } = await database().query("SELECT * FROM kb_documents WHERE collection_id=$1", [c.id]);
  const existing = new Map(rows.map((doc) => [doc.path, doc]));
  const paths = new Set(files.map((f) => f.path));
  await progress(job, files.length, 0);
  for (const old of rows) {
    if (signal.aborted) throw interrupted();
    if (!paths.has(old.path)) await publish(job, c, old, null);
  }
  for (const [i, file] of files.entries()) {
    if (signal.aborted || !indexEnabled()) throw interrupted();
    await indexOne(job, c, existing.get(file.path), file, signal);
    await progress(job, files.length, i + 1);
  }
}

export async function indexNext(signal = new AbortController().signal) {
  if (!indexEnabled() || signal.aborted) return false;
  const {
    rows: [job],
  } = await rawDatabase().query("SELECT * FROM workbench_scope.claim_kb()");
  if (!job) return false;
  await withDatabaseScope({ workspaceId: job.workspace_id }, async () => {
    try {
      await scan(job, signal);
      await inspectBatch(job, signal);
      await database().query(
        `UPDATE kb_jobs SET lease=NULL,expires=NULL,attempts=0,checked_at=now(),completed=$3,
        due=CASE WHEN requested=$3 THEN now()+interval '5 minutes' ELSE now() END
        WHERE collection_id=$1 AND lease=$2`,
        [job.collection_id, job.lease, job.requested]
      );
    } catch (error) {
      const reason = error instanceof RequestError ? error.message : "sourceUnavailable";
      await database().query(
        `UPDATE kb_jobs SET lease=NULL,expires=NULL,error=$3,attempts=attempts+1,
        due=CASE WHEN requested<>$4 OR $3='knowledgeInterrupted' THEN now()
          ELSE now()+make_interval(secs=>least(300,5*(attempts+1))) END
        WHERE collection_id=$1 AND lease=$2`,
        [job.collection_id, job.lease, reason, job.requested]
      );
      if (!(error instanceof RequestError)) console.error("Knowledge scan failed", error.code ?? error.name);
    }
  });
  return true;
}

export async function indexLoop(signal) {
  while (!signal.aborted) {
    try {
      if (await indexNext(signal)) continue;
    } catch (error) {
      console.error("Knowledge claim failed", error.code ?? error.name);
    }
    await delay(2000, null, { signal }).catch(() => {});
  }
}
