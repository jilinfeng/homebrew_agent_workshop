// Diagnostic only. Reuse P6 semantic proposals against the same ordered
// synthetic notes. This neither replays PostgreSQL nor measures the new prompt.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
const separate = process.argv.includes("--p65");
const { holdout, holdoutFingerprint } = separate ? await import("./p65.mjs") : await import("../p2/p45.mjs");
import { semanticGroups, semanticRequest, reviewedActions } from "../../src/capabilities/memory-semantic.js";

const root = separate ? ".w7-runs/p65" : ".w7-runs/p6";
assert.equal(JSON.parse(readFileSync(root + "/summary.json", "utf8")).holdoutFingerprint, holdoutFingerprint);
const dir = root + "/requests";
const rows = readFileSync(root + "/main.jsonl", "utf8")
  .trim()
  .split("\n")
  .map(JSON.parse);
const captures = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(dir + "/" + f, "utf8")))
  .filter((r) => r.stage === "main" && r.arm === "semantic" && r.type === "organizer");
assert.equal(new Set(captures.map((c) => c.index)).size, 80);
assert.equal(captures.length, 80);
const summary = {
  accepted: 0,
  previouslyWritten: 0,
  restored: [],
  wrongWritesBlocked: [],
  previouslyCorrectSkipped: [],
  quarantined: [],
  stillSkipped: [],
  assumedStop: 0,
};
for (const c of captures) {
  const s = holdout[c.index];
  assert.ok(s.query);
  const prior = rows.find((r) => r.index === c.index && r.arm === "semantic");
  const entries = semanticGroups(
    s.prompts.map((prompt, i) => ({ prompt, run_id: String(i), created_at: new Date(i) })),
    s.project
  );
  const notes = s.notes.map((n, i) => ({
    ...n,
    id: "n" + i,
    revision: 1,
    kind: s.project ? "decision" : "preference",
    sourceRun: "old",
    locked: false,
  }));
  const plan = semanticRequest("deepseek", "deepseek-flash", entries, notes);
  assert.ok(plan.catalog.every((n) => n.full));
  if (!c.finish) summary.assumedStop++;
  const diagnostics = {};
  const accepted = await reviewedActions(
    { finish_reason: c.finish ?? "stop", message: { content: c.result } },
    plan,
    diagnostics
  );
  assert.ok(!diagnostics.unavailable);
  if (diagnostics.quarantined) summary.quarantined.push(c.index + 1);
  if (prior.correct) summary.previouslyWritten++;
  if (!accepted.length) {
    if (prior.correct) summary.previouslyCorrectSkipped.push(c.index + 1);
    else if (prior.writes) summary.wrongWritesBlocked.push(c.index + 1);
    summary.stillSkipped.push(c.index + 1);
    continue;
  }
  assert.equal(accepted.length, 1);
  const [entry] = accepted;
  const target = ["REINFORCE", "UPDATE"].includes(s.group) ? notes[s.target] : undefined;
  assert.equal(entry.id, target?.id);
  assert.equal(entry.content, s.group === "REINFORCE" ? target.content : s.prompts[0]);
  summary.accepted++;
  if (!prior.correct) summary.restored.push(c.index + 1);
}
console.log(JSON.stringify(summary, null, 2));
if (!process.argv.includes("--diagnose")) assert.deepEqual(summary.previouslyCorrectSkipped, []);
