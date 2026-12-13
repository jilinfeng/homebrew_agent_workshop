import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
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
  assert.equal(manifest.calls, 90);
  assert.equal(cases.filter((c) => c.group === "REINFORCE").length, 30);
  const prompts = new Set(cases.flatMap((c) => c.prompts));
  assert.ok(pilot.every((c) => c.prompts.every((p) => !prompts.has(p))));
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
    const score = JSON.parse(output.split("\n").find((line) => line.startsWith('{"arm":"semantic"')));
    assert.equal(score.matched, 30);
    assert.equal(score.validatedMatches, 0);
    assert.equal(score.correct, 50);
    assert.equal(score.wrong, 0);
    assert.equal(score.positives, 80);
    await writeFile(join(dir, "manifest.json"), "{}");
    assert.throws(() => run("score", "full", dir), /fixture\/request mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
