// Only reads local receipts. Compare against the separately archived scores.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { memoryReport, summarize } from "../../src/admin/memory-report.js";
import { knowledgeReport, knowledgeStats } from "../../src/admin/knowledge-report.js";
const load = (file) => JSON.parse(readFileSync(file));
const replay = (suite, dir) =>
  JSON.parse(
    execFileSync("python3", ["-B", "scripts/evaluations/preflight.py", suite, "--replay", dir], { encoding: "utf8" }),
  );
const folder = process.argv[2] ?? "eval/runs/081";
const reference = load(folder + "/archive/report.json");
const result = memoryReport({ ...reference, ...replay("memory", folder) });
assert.deepEqual(result, reference);
console.log("Memory replay matched", summarize(result));
for (const [index, dir] of [
  [1, "v079"],
  [2, "v079b"],
]) {
  const baseline = knowledgeReport(load("docs/plan/评测样例/079-w7-b" + index + ".json"));
  const data = replay("knowledge", ".w7-runs/" + dir + "/vue");
  assert.ok(data.revision.startsWith(baseline.revision));
  const report = knowledgeReport({ ...baseline, ...data });
  assert.deepEqual(report.cases, baseline.cases);
  const stats = knowledgeStats(report);
  console.log("W7 replay matched", index, stats.completed, stats.cited, stats.tokens);
}
