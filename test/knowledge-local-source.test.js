import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rename, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openLocalBlock, snapshotLocalSource, validateLocator } from "../src/knowledge/local-source.js";

const unavailable = { message: "knowledgeSourceUnavailable", status: 404 };
const source = "# 规则\r\n第一条\r\n第二条\r\n";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "w7-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const row = { root, workspaceId: "w", projectId: null, collectionId: "c", rootId: "r",
    documentId: "d", revisionId: "v1", accessVersion: 1, path: "目录/规定.md" };
  const resolve = async () => row;
  const file = join(root, row.path);
  await mkdir(join(root, "目录"));
  await writeFile(file, source);
  const { version } = await snapshotLocalSource(resolve);
  const block = { version, locator: { kind: "lines", start: 2, end: 3 } };
  return { root, row, file, resolve, block };
}

test("local sources pin the exact bytes and one-based Markdown line range", async (t) => {
  const { resolve, block } = await setup(t);
  assert.equal((await openLocalBlock(resolve, JSON.parse(JSON.stringify(block)))).text, "第一条\n第二条");
  assert.match(block.version.sha256, /^[0-9a-f]{64}$/);
  assert.equal("root" in block.version, false);
  await assert.rejects(openLocalBlock(resolve, { ...block, locator: { kind: "lines", start: 1, end: 4 } }), unavailable);
});

test("same-name rewrite or replacement invalidates old evidence even before reindex", async (t) => {
  const { file, resolve, block } = await setup(t);
  await writeFile(file, source.replace("第一条", "新条款"));
  await assert.rejects(openLocalBlock(resolve, block), unavailable);
  const { version } = await snapshotLocalSource(resolve);
  await writeFile(file + ".tmp", source.replace("第一条", "新条款"));
  await rename(file + ".tmp", file);
  await assert.rejects(openLocalBlock(resolve, { ...block, version }), unavailable);
  assert.equal((await snapshotLocalSource(resolve)).version.sha256, version.sha256);
});

test("a move with stable document ID and a deletion both fail closed", async (t) => {
  const { file, root, row, resolve, block } = await setup(t);
  row.path = "规定.md";
  const moved = join(root, row.path);
  await rename(file, moved);
  await writeFile(file, "另一个文件");
  await assert.rejects(openLocalBlock(resolve, block), unavailable);
  const { version } = await snapshotLocalSource(resolve);
  await unlink(moved);
  await assert.rejects(openLocalBlock(resolve, { ...block, version }), unavailable);
});

test("revocation, regrant, binding and project changes invalidate old references", async (t) => {
  const { row, resolve, block } = await setup(t);
  await assert.rejects(openLocalBlock(async () => null, block), unavailable);
  for (const field of ["workspaceId", "projectId", "rootId", "collectionId", "documentId", "revisionId"]) {
    await assert.rejects(openLocalBlock(async () => ({ ...row, [field]: "other" }), block), unavailable);
  }
  row.accessVersion++;
  await assert.rejects(openLocalBlock(resolve, block), unavailable);
});

test("recheck authority after reading, including a concurrent withdrawal", async (t) => {
  const { row, block } = await setup(t);
  let reads = 0;
  await assert.rejects(openLocalBlock(async () => ++reads === 1 ? row : null, block), unavailable);
  assert.equal(reads, 2);
});

test("ignore hidden paths, links, traversal and files larger than the upload limit", async (t) => {
  const { file, row, root, resolve } = await setup(t);
  await symlink(file, join(root, "external.md"));
  for (const path of ["/etc/passwd", "../test.md"]) {
    await assert.rejects(snapshotLocalSource(async () => ({ ...row, path })), { message: "invalidProjectPath" });
  }
  for (const path of [".hidden/file.md", "external.md", "file.exe"]) {
    await assert.rejects(snapshotLocalSource(async () => ({ ...row, path })), unavailable);
  }
  await link(file, join(root, "link.md"));
  await assert.rejects(snapshotLocalSource(resolve), unavailable);
  await unlink(join(root, "link.md"));
  await truncate(file, 32 * 1024 * 1024 + 1);
  await assert.rejects(snapshotLocalSource(resolve), { message: "fileTooLarge" });
});

test("binary blocks return the pinned original bytes and reject changed files", async (t) => {
  const { root, row, resolve } = await setup(t);
  row.path = "扫描.pdf";
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff]);
  await writeFile(join(root, row.path), bytes);
  const { version } = await snapshotLocalSource(resolve);
  const locator = { kind: "page", page: 1 };
  assert.deepEqual(await openLocalBlock(resolve, { version, locator }), { bytes, locator });
  await assert.rejects(openLocalBlock(resolve, { version, locator: { kind: "notes", slide: 1 } }),
    /invalidKnowledgeLocator/);
  await writeFile(join(root, row.path), "changed");
  await assert.rejects(openLocalBlock(resolve, { version, locator }), unavailable);
});

test("typed locators reject wrong formats, forged targets and invalid bounds", () => {
  for (const [path, locator] of [
    ["a.docx", { kind: "cell", table: 1, row: 2, column: 3 }],
    ["a.doc", { kind: "paragraph", paragraph: 1 }],
    ["a.pdf", { kind: "page", page: 2, box: [0, 0.1, 1, 1] }],
    ["a.pptx", { kind: "notes", slide: 2 }],
    ["a.ppt", { kind: "object", slide: 1, object: 2 }]
  ]) {
    validateLocator(path, locator);
    assert.throws(() => validateLocator(path, { ...locator, url: "file:///foo" }), /invalidKnowledgeLocator/);
    assert.throws(() => validateLocator("other.md", locator), /invalidKnowledgeLocator/);
  }
  for (const [path, locator] of [
    ["a.docx", { kind: "page", page: 1 }],
    ["a.pptx", { kind: "slide", slide: 0 }],
    ["a.pdf", { kind: "page", page: 2, box: [0.8, 0.3, 0.1, 0.7] }],
    ["a.md", { kind: "lines", start: 3, end: 2 }]
  ]) assert.throws(() => validateLocator(path, locator), /invalidKnowledgeLocator/);
});
