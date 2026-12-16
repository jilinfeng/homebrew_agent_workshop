// Local review only. Raw answers never enter reports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { memoryReport, memorySuite } from "../../src/admin/memory-report.js";
import { knowledgeReport } from "../../src/admin/knowledge-report.js";
import { caseKey } from "../../src/admin/evaluation.js";
import { reviewAxis, stability } from "../../src/admin/evaluation-quality.js";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const load = (file) => JSON.parse(readFileSync(file, "utf8"));
const bytes = readFileSync(new URL("./quality-v1.json", import.meta.url));
assert.equal(hash(bytes), "bfa1df15fe5f0b054bf9b635a16e060a5e7ed05f3c1642ee56a2d764f83409aa");
const sets = JSON.parse(bytes);
const [command, name, ...paths] = process.argv.slice(2);
function checked(path) {
  const { id, recordedAt, ...data } = load(path);
  return data.suite === memorySuite ? memoryReport(data) : knowledgeReport(data);
}
function valid(value) {
  assert.ok(["pass", "fail"].includes(value));
  return value;
}
function reviewer(source) {
  assert.ok(["ai", "human"].includes(source));
  return source;
}
function run() {
  if (command === "stability") {
    const [first, ...others] = [name, ...paths].map(checked);
    return stability(first, others);
  }
  if (command === "review" || command === "apply") {
    const report = checked(name);
    const questions = report.cases.filter((row) => reviewAxis(row) && !row.facts && !row.review);
    const form = {
      digest: hash(JSON.stringify(report)),
      source: null,
      items: Object.fromEntries(questions.map((row) => [caseKey(row), { axis: reviewAxis(row), result: null }])),
    };
    if (command === "review") return form;
    const filled = load(paths[0]);
    assert.equal(form.digest, filled.digest);
    const source = reviewer(filled.source);
    let changed = 0;
    for (const [id, item] of Object.entries(filled.items)) {
      assert.equal(form.items[id]?.axis, item.axis);
      const row = questions.find((row) => caseKey(row) === id);
      assert(row);
      if (item.result === null) continue;
      row[row.arm ? "facts" : "review"] = { source, result: valid(item.result) };
      changed++;
    }
    assert(changed > 0);
    return report.suite === memorySuite ? memoryReport(report) : knowledgeReport(report);
  }
  assert(["holdout", "regression"].includes(name));
  const cases = sets[name];
  const digest = hash(JSON.stringify(cases));
  if (command === "prompts") return { name, digest, cases: cases.map(([id, , turns]) => ({ id, turns })) };
  if (command === "rubric")
    return {
      name,
      digest,
      source: null,
      items: cases.map(([id, axis, , criterion]) => ({ id, axis, criterion, result: null })),
    };
  assert.equal(command, "score");
  const data = load(paths[0]);
  assert.equal(data.name, name);
  assert.equal(data.digest, digest);
  assert.equal(data.items.length, cases.length);
  const source = reviewer(data.source),
    axes = {},
    failed = [],
    pending = [];
  for (const [i, [id, axis, , criterion]] of cases.entries()) {
    const item = data.items[i];
    assert.deepEqual([item.id, item.axis, item.criterion], [id, axis, criterion]);
    const s = (axes[axis] ??= { pass: 0, fail: 0, pending: 0 });
    if (item.result === null) {
      pending.push(id);
      s.pending++;
      continue;
    }
    s[valid(item.result)]++;
    if (item.result === "fail") failed.push(id);
  }
  return { name, digest, source, axes, failed, pending };
}
console.log(JSON.stringify(run(), null, 2));
