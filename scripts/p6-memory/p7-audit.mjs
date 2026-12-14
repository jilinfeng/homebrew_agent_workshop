// Local counterfactual only. Keep the provider's operation and target
// constant. Remove the new field for the previous protocol, never repair it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { holdout, holdoutFingerprint } from "./p7.mjs";
import * as current from "../../src/capabilities/memory-semantic.js";

const dir = ".w7-runs/p7";
const frozen = await import(pathToFileURL(resolve(dir, "frozen/src/capabilities/memory-semantic.js")));
const previous = await import(pathToFileURL(resolve(dir, "baseline/src/capabilities/memory-semantic.js")));
assert.ok(process.env.MEMORY_NLI_SOCKET);
globalThis.fetch = () => {
  throw Error("Offline only");
};
const rows = readFileSync(dir + "/main.jsonl", "utf8")
  .trim()
  .split("\n")
  .map(JSON.parse)
  .filter((r) => r.arm === "semantic");
assert.equal(rows.length, holdout.length);
assert.equal(new Set(rows.map((r) => r.index)).size, holdout.length);
const receipts = readdirSync(dir + "/requests")
  .filter((n) => n.endsWith(".json"))
  .map((n) => JSON.parse(readFileSync(dir + "/requests/" + n, "utf8")))
  .filter((r) => r.stage === "main" && r.type === "organizer" && r.arm === "semantic");
assert.equal(receipts.length, rows.filter((r) => r.sent).length);

async function replay(api, s, capture, strip) {
  const entries = api.semanticGroups(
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
  const plan = api.semanticRequest("deepseek", "deepseek-flash", entries, notes);
  assert.ok(plan.catalog.every((m) => m.full));
  let content = capture.result;
  if (strip) {
    const result = JSON.parse(content);
    for (const action of result.actions) if (action.op === "REINFORCE") delete action.slots;
    content = JSON.stringify(result);
  }
  const stats = { reasons: new Set() };
  let writes;
  try {
    writes = await api.reviewedActions({ finish_reason: capture.finish, message: { content } }, plan, stats);
  } catch (e) {
    if (e.message !== "Invalid semantic memory response" && !(e instanceof SyntaxError)) throw e;
    return { state: "invalid" };
  }
  assert.ok(!stats.unavailable);
  if (!writes.length) return { state: "skipped", reasons: [...stats.reasons] };
  const [entry] = writes;
  const target = ["REINFORCE", "UPDATE"].includes(s.group) ? notes[s.target] : undefined;
  const correct =
    writes.length === 1 &&
    entry.id === target?.id &&
    entry.content === (s.group === "REINFORCE" ? target.content : s.prompts[0]) &&
    entry.explicitRuns.length === 1;
  return { state: correct ? "correct" : "wrong", mode: entry.openNames ? "nli" : "rules" };
}
const result = { holdoutFingerprint, misses: {}, gains: [], losses: [], differences: [], modes: {} };
for (const row of rows) {
  const s = holdout[row.index],
    n = row.index + 1;
  if (!s.query) {
    assert.equal(row.writes, 0);
    continue;
  }
  const capture = receipts.find((c) => c.index === row.index);
  assert.equal(!!capture, row.sent);
  const before = capture ? await replay(previous, s, capture, true) : { state: "screened" };
  const fixed = capture ? await replay(current, s, capture, false) : { state: "screened" };
  const after = capture ? await replay(frozen, s, capture, false) : { state: "screened" };
  const baseline = capture ? await replay(frozen, s, capture, true) : { state: "screened" };
  for (const [name, v] of Object.entries({ previous: before, noSlots: baseline, frozen: after, fixed })) {
    const counts = (result.modes[name] ??= { correct: 0, wrong: 0, reinforced: 0 });
    if (v.state === "correct") {
      counts.correct++;
      if (s.group === "REINFORCE") counts.reinforced++;
    }
    if (v.state === "wrong") counts.wrong++;
  }
  if (after.state !== fixed.state) (result.postChanges ??= []).push(n);
  if (before.state !== "correct" && after.state === "correct") result.gains.push(n);
  if (before.state === "correct" && after.state !== "correct") result.losses.push(n);
  if (
    (after.state === "correct") !== row.correct ||
    (after.state === "wrong") !== (row.writes > 0 && !row.correct)
  )
    result.differences.push(n);
  if (!row.correct) {
    const d = row.diagnostic;
    const reason = !row.sent
      ? "screened"
      : d.rejected || d.batchFailed
        ? "invalid"
        : row.writes
          ? "wrongWrite"
          : !row.matched
            ? "proposal"
            : d.ungrounded
              ? "ungrounded"
              : d.checked
                ? "nli"
                : after.reasons?.includes("ambiguousTarget")
                  ? "ambiguous"
                  : "local";
    (result.misses[reason] ??= []).push(n);
  }
}
console.log(JSON.stringify(result, null, 2));
