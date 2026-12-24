import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm, symlink, link } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deliveryChecker } from "../sandbox/delivery-check.mjs";

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("check distinguishes file changes, parse failures and repeated reads without exposing content", async t => {
  const path = join(await workspace(t), "data.jsonl");
  const check = deliveryChecker();
  const read = () => check(() => path);
  assert.equal((await read()).status, "missing");
  await writeFile(path, "");
  assert.equal((await read()).status, "empty");
  await writeFile(path, '{}\nprivate-data\n');
  const invalid = await read();
  assert.equal(invalid.status, "invalid");
  assert.equal(invalid.line, 2);
  assert.doesNotMatch(JSON.stringify(invalid), /private-data/);
  await writeFile(path, '{}\r\n42\r\n');
  assert.deepEqual(await read(), { bytes: 8, format: "jsonl", status: "parsed", rows: 2, changed: true });
  assert.equal((await read()).changed, false);
  await writeFile(path, '{}\r\n43\r\n');
  assert.equal((await read()).changed, true);
  assert.equal((await deliveryChecker()(() => path)).changed, undefined);
});

test("delivery check bounds reads and refuses links", async t => {
  const root = await workspace(t);
  const path = join(root, "out.json");
  const check = deliveryChecker();
  await writeFile(path, Buffer.alloc(262145));
  assert.equal((await check(() => path)).status, "unchecked");
  await writeFile(path, "{} {}");
  assert.equal((await check(() => path)).status, "invalid");
  await writeFile(path, Buffer.from([255]));
  assert.equal((await check(() => path)).status, "invalid");
  await symlink(path, join(root, "alias"));
  await assert.rejects(check(() => join(root, "alias")));
  await link(path, join(root, "hard"));
  await assert.rejects(check(() => path));
});
