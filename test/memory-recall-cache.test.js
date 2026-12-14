import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, link, rm, symlink, writeFile, utimes, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, entryName, memoryDocument } from "../src/capabilities/memory-files.js";
import { readRecallFile, readRecallFiles } from "../src/capabilities/memory-recall-cache.js";
import { rawDatabase, withDatabaseScope } from "../src/database/client.js";
import { recallForRun, searchPlan, searchMemories } from "../src/capabilities/memory.js";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "recall-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await mkdir(join(dir, "entries"));
  const item = {
    id: randomUUID(),
    revision: 1,
    title: "枕头",
    kind: "preference",
    summary: "",
    locked: true,
    content: "枕头必须配有枕套",
  };
  const text = memoryDocument(item);
  const row = {
    id: item.id,
    hash: digest(text),
    kind: item.kind,
    locked: true,
    projectId: null,
    revision: 1,
    stage: "long",
  };
  const path = join(dir, "entries", entryName(row));
  await writeFile(path, text);
  return {
    dir,
    row,
    path,
    text,
    read: (patch = {}, version = "v") => readRecallFile(dir, { ...row, ...patch }, version),
  };
}

test("authorized reads share a frozen file, not lifecycle state, across overlapping runs", async (t) => {
  const { read, path, row, text } = await fixture(t);
  const reading = read({ evidence: ["old"] });
  assert.equal(read(), reading);
  const first = await reading;
  assert.equal(first.evidence, undefined);
  assert.ok(Object.isFrozen(first));
  assert.equal(await read(), first);
  assert.notEqual(await read({}, "changed"), first);
  assert.notEqual(await read({ locked: false }), first);
  await assert.rejects(read({ hash: digest("wrong") }), /memoryConflict/);
  await assert.rejects(read({ revision: 2 }), { code: "ENOENT" });
  const other = await fixture(t);
  await writeFile(join(other.dir, "entries", entryName(row)), text);
  assert.notEqual(await readRecallFile(other.dir, row, "v"), first);
  await rm(path);
  await assert.rejects(read(), { code: "ENOENT" });
  await writeFile(path, text);
  assert.notEqual(await read(), first);
});

test("warm reads reject edited, linked and missing files, and recover after a failed check", async (t) => {
  const { read, path, text } = await fixture(t);
  await read();
  const before = await stat(path);
  await writeFile(path, text.replace("枕套", "靠垫"));
  await utimes(path, before.atime, before.mtime);
  await assert.rejects(read(), /memoryConflict/);
  await writeFile(path, text);
  await read();
  const alias = path + ".link";
  await link(path, alias);
  await assert.rejects(read(), /Invalid memory file/);
  await rm(alias);
  await read();
  await rm(path);
  await writeFile(alias, text);
  await symlink(alias, path);
  await assert.rejects(read(), { code: "ELOOP" });
});

test("only identical batches share in-flight checks and failed attempts can retry", async (t) => {
  const { dir, row, path } = await fixture(t);
  const batch = (rows, deadline = performance.now() + 1000) => readRecallFiles(dir, rows, "v", deadline);
  await assert.rejects(batch([row], 0), /deadline/);
  const first = batch([row]);
  assert.equal(batch([{ ...row }]), first);
  const changed = batch([{ ...row, hash: digest("invalid") }]);
  assert.notEqual(changed, first);
  await assert.rejects(changed, /memoryConflict/);
  assert.ok(Object.isFrozen(await first));
  assert.notEqual(batch([row]), first);
  await batch([row]);
  await rm(path);
  await assert.rejects(batch([row]), { code: "ENOENT" });
});

test("warm hits cannot extend the verification lifetime", async (t) => {
  const { read } = await fixture(t);
  let time = performance.now();
  t.mock.method(performance, "now", () => time);
  const first = await read();
  time += 29000;
  assert.equal(await read(), first);
  time += 2000;
  assert.notEqual(await read(), first);
});

test("vector skipping is safe for decisive rankings but preserves ties, unanchored hits and explicit search", () => {
  const note = (title) =>
    Object.freeze({ id: title, title, content: title + "必须保留原件", summary: "", kind: "preference" });
  const a = note("凭单"),
    b = note("收据"),
    style = note("回复语言");
  const items = [b, style, a];
  const question = "凭单的硬性要求";
  const plan = searchPlan(items, question);
  assert.equal(plan.needsVectors, false);
  assert.deepEqual(plan.rank(), [a, style]);
  for (const item of items) assert.deepEqual(plan.rank(new Map([[item.id, 1]])), plan.rank());
  assert.equal(searchPlan(items, "收据有什么用途").needsVectors, false);
  assert.equal(searchPlan(items, "凭单与收据的要求").needsVectors, true);
  const weak = searchPlan(items, "原始材料的规定");
  assert.ok(weak.needsVectors);
  const high = new Map([[a.id, 0.99]]);
  assert.ok(weak.rank(high).includes(a));
  assert.ok(!weak.rank().includes(a));
  assert.ok(searchMemories(items, "收据有什么用途", false, high).includes(b));
});

test("concurrent recall bounds connection attempts per workspace and discards expired waiters", async (t) => {
  const workspace = randomUUID();
  const other = randomUUID();
  const gate = Promise.withResolvers();
  let attempts = 0;
  t.mock.method(rawDatabase(), "connect", async () => {
    attempts++;
    if (attempts <= 6) await gate.promise;
    return {
      release() {},
      async query() {
        return { rows: [] };
      },
    };
  });
  function start(workspaceId, budget = 3000) {
    return withDatabaseScope({ workspaceId }, () =>
      recallForRun(workspaceId, null, "qwen", performance.now() + budget)
    );
  }
  const active = Array.from({ length: 6 }, () => start(workspace));
  assert.equal(attempts, 6);
  const queued = start(workspace);
  assert.equal(await start(workspace, 5), undefined);
  assert.equal(attempts, 6);
  await start(other);
  assert.equal(attempts, 7);
  gate.resolve();
  await Promise.all([...active, queued]);
  assert.equal(attempts, 8);
  await assert.rejects(startFromDifferentScope(), /notFound/);
  function startFromDifferentScope() {
    return withDatabaseScope({ workspaceId: other }, () =>
      recallForRun(workspace, null, "qwen", performance.now() + 100)
    );
  }
  assert.equal(attempts, 8);
});
