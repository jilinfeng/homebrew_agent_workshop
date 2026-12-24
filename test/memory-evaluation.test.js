import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { cases, pilot } from "../scripts/memory-cases.mjs";

const run = (...args) =>
  execFileSync(process.execPath, ["scripts/compare-memory.mjs", ...args], {
    encoding: "utf8",
    env: { MEMORY_EXPAND_BATCH: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
test("memory benchmark uses separate pilot inputs and counts both arms before dispatch", () => {
  const manifest = JSON.parse(run());
  assert.equal(manifest.samples, 100);
  // Basic selection now considers the 15 exact updates as well.
  assert.equal(manifest.calls, 105);
  assert.equal(cases.filter((c) => c.group === "REINFORCE").length, 30);
  const prompts = new Set(cases.flatMap((c) => c.prompts));
  assert.ok(pilot.every((c) => c.prompts.every((p) => !prompts.has(p))));
});
test("forced reinforcement controls exercise the production validator without a model", () => {
  execFileSync(process.execPath, ["scripts/probe-reinforcement.mjs"], { env: {}, stdio: "pipe" });
});
test("matching a paraphrase is distinct from clearing write validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "score-memory-"));
  try {
    await writeFile(join(dir, "manifest.json"), run());
    for (const [id, c] of cases.entries()) {
      const op = c.group === "DISTINCT" ? "ADD" : c.group;
      if (["IGNORE", "CONFLICT"].includes(op)) continue;
      const action = { op, refs: ["S1"] };
      if (["UPDATE", "REINFORCE"].includes(op))
        action.target = "M" + (c.notes.findIndex((n) => n.id === "expected") + 1);
      for (const arm of ["basic", "semantic"]) {
        const payload = arm === "basic" ? { keep: ["u1"] } : { actions: [action] };
        const choice = { finish_reason: "stop", message: { content: JSON.stringify(payload) } };
        await writeFile(join(dir, arm + "-" + id + ".json"), JSON.stringify({ choice, tokens: 1, ms: 5 }));
      }
    }
    const output = run("score", "full", dir);
    const basic = JSON.parse(output.split("\n").find(line => line.startsWith('{"arm":"basic"')));
    assert.equal(basic.wrong, 0);
    const missed = Object.values(basic.missedCases).flat();
    for (const [i, sample] of cases.entries())
      if (sample.group === "UPDATE") assert.ok(!missed.includes(i + 1));
    const score = JSON.parse(output.split("\n").find((line) => line.startsWith('{"arm":"semantic"')));
    assert.equal(score.matched, 30);
    assert.equal(score.validatedMatches, 6);
    assert.deepEqual(score.structuredMatches, [9, 19]);
    assert.equal(score.correct, 56);
    assert.equal(score.missedCases.unverifiedClaim.length, 24);
    assert.ok(!score.missedCases.unverifiedClaim.includes(3));
    assert.equal(score.wrong, 0);
    assert.equal(score.positives, 80);
    // A wrong target can also fail the claim check. Attribute that miss
    // to selection first, instead of diagnosing an overly strict validator.
    const wrongFile = join(dir, "semantic-2.json");
    const wrong = JSON.parse(await readFile(wrongFile, "utf8"));
    const actions = JSON.parse(wrong.choice.message.content);
    actions.actions[0].target = "M1"; // Case 3 has its true target at M2.
    wrong.choice.message.content = JSON.stringify(actions);
    await writeFile(wrongFile, JSON.stringify(wrong));
    const rescored = run("score", "full", dir);
    const changed = JSON.parse(rescored.split("\n").find((line) => line.startsWith('{"arm":"semantic"')));
    assert.equal(changed.matched, 29);
    assert.deepEqual(changed.missedCases.differentActionOrTarget, [3]);
    assert.equal(changed.missedCases.unverifiedClaim.length, 24);
    await writeFile(join(dir, "manifest.json"), "{}");
    assert.throws(() => run("score", "full", dir), /fixture\/request mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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
