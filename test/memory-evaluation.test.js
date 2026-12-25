import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

test("blind review hides automatic labels, detects edits and separates uncertain cases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-memory-"));
  try {
    const review = (...args) =>
      execFileSync(process.execPath, ["scripts/review-memory.mjs", ...args], {
        encoding: "utf8",
        env: {},
        stdio: "pipe",
      });
    const raw = review("export");
    assert.doesNotMatch(raw, /expected|REINFORCE|DISTINCT|sourceRun/);
    const records = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 100);
    const file = join(dir, "review.jsonl");
    const write = () => writeFile(file, records.map((r) => JSON.stringify(r)).join("\n"));
    await write();
    assert.throws(() => review("audit", file), /Missing or invalid/);
    for (const row of records) row.action = "UNCERTAIN";
    await write();
    const result = JSON.parse(review("audit", file));
    assert.equal(result.uncertain.length, 100);
    assert.deepEqual(result.disputed, []);
    records[0].prompts[0] = "改写后的样本";
    await write();
    assert.throws(() => review("audit", file), /edited/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
