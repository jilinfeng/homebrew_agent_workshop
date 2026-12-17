import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rankStorage, summarize } from "../src/resources/inventory.js";
import { storedBytes } from "../src/resources/storage.js";

test("inventory separates quota, runtime files and estimated records", () => {
  const data = summarize({ files:1, projects:2, artifacts:3, images:4, memories:5, knowledge:6,
    indexed:7, pi:8, sessions:9, runs:10, events:11, traces:12 }, 28);
  assert.equal(data.bytes, 21);
  assert.equal(data.quota, 28);
  assert.equal(data.records, 42);
  assert.equal(data.total, 78);
  const report = rankStorage([{ id:"b", storage:summarize({},0) }, { id:"a", storage:summarize({}) },
    { id:"c", storage:data }]);
  assert.equal(report.full, 2);
  assert.deepEqual(report.items.map(item=>item.id), ["c","a","b"]);
  assert.equal(report.storage.total, 78);
  assert.equal(report.storage.quota, 28);
  assert.equal(rankStorage([]).storage.total, 0);
});

test("file measurement skips Git internals, missing paths and symlinks into other accounts", async t => {
  const root = await mkdtemp(join(tmpdir(),"storage-check-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,"a",".git"),{recursive:true});
  await mkdir(join(root,"b"));
  await writeFile(join(root,"a","file"), "你好");
  await writeFile(join(root,"a",".git","config"), "ignored");
  await writeFile(join(root,"b","other"), "private");
  await symlink(join(root,"b"),join(root,"a","link"));
  assert.equal(await storedBytes(join(root,"a")),6);
  assert.equal(await storedBytes(join(root,"missing")),0);
});
