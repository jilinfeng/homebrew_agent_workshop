import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulationPlan } from "../src/admin/evaluation-jobs.js";
import { simulateNext } from "../src/admin/evaluation-runner.js";

const input = {
  key: "a".repeat(32),
  mode: "simulation",
  suite: "memory",
  budget: { requests: 10, input: 1000, output: 200 },
};
test("plans bind server-side models, fixture digests and ordered full pairs", () => {
  const memory = simulationPlan(input);
  assert.equal(memory.items.length, 24);
  assert.equal(memory.model, "deepseek-flash");
  assert.match(memory.questions, /^[a-f0-9]{64}$/);
  assert.match(memory.rubric, /^[a-f0-9]{64}$/);
  assert.deepEqual(simulationPlan({ ...input, questions: ["12", "02"] }).items, [
    "02-basic",
    "02-semantic",
    "12-basic",
    "12-semantic",
  ]);
  const vue = simulationPlan({ ...input, suite: "knowledge" });
  assert.equal(vue.items.length, 40);
  assert.equal(vue.route, "B");
  assert.equal(vue.model, "glm-5.3-flash");
  for (const k of ["questions", "anchors", "corpusContent"]) assert.match(vue[k], /^[a-f0-9]{64}$/);
});
test("job API refuses ambiguous scopes, injected options and invalid ceilings", () => {
  for (const diff of [
    { key: "bad" },
    { suite: "constructor" },
    { suite: "fixed" },
    { mode: "live" },
    { model: "other" },
    { args: [] },
    { baseline: "bad" },
    { questions: [] },
    { questions: ["02", "02"] },
    { questions: ["02-basic"] },
    { questions: ["13"] },
    { questions: [2] },
    { budget: {} },
    { budget: { ...input.budget, other: 1 } },
    ...[0, -1, 1.1, "10", null, 2 ** 31].map((output) => ({ budget: { ...input.budget, output } })),
  ]) {
    assert.throws(
      () => simulationPlan({ ...input, ...diff }),
      (e) => e.status === 400,
    );
  }
});
test("simulation stops before dispatch on denied admission and cannot execute a live job", async () => {
  const calls = [];
  const task = { id: "fake", lease: "fixture", plan: simulationPlan(input) };
  const db = {
    async query(sql, args) {
      if (args) calls.push(args[2]);
      return { rows: [{ task, state: "blocked" }] };
    },
  };
  assert.equal((await simulateNext(db)).state, "blocked");
  assert.deepEqual(calls, ["reserve"]);
  task.plan.mode = "live";
  await assert.rejects(simulateNext(db), /Unsupported/);
  assert.equal(calls.length, 1);
});
test("missing or altered local packs fail before replay without revealing content", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "eval-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const stage of ["missing", "modified"]) {
    if (stage === "modified")
      for (let i = 1; i <= 12; i++) {
        const id = "qf-memory-" + String(i).padStart(2, "0");
        writeFileSync(join(dir, id + ".json"), JSON.stringify({ id, sessions: ["private-fixture"] }));
      }
    const r = spawnSync("python3", ["-B", "scripts/evaluations/preflight.py", "memory", "--replay", dir], {
      encoding: "utf8",
    });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /Evaluation check failed/);
    assert.doesNotMatch(r.stderr, /private-fixture/);
  }
});
