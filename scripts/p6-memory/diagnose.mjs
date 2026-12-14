// Offline attribution of P6.5 misses and check of the post-freeze exact-title fix.
// Read only the recorded synthetic questions and note text, never API credentials.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { searchPlan } from "../../src/capabilities/memory.js";
import { parseClaim, compareClaims } from "../../src/capabilities/memory-claims.js";
import { holdout } from "./p65.mjs";

const rows = readFileSync(".w7-runs/p65/main.jsonl", "utf8").trim().split("\n").map(JSON.parse);
assert.equal(rows.length, holdout.length * 2);
const misses = {},
  lookupChanges = [],
  incomplete = [],
  controls = [],
  unverified = [],
  toolErrors = [];
for (const row of rows) {
  const s = holdout[row.index],
    number = row.index + 1;
  assert.equal(row.group, s.group);
  if (!row.chat.complete) incomplete.push([number, row.arm]);
  if (row.chat.tools.some((t) => t.failed)) toolErrors.push([number, row.arm]);
  if (!row.expectWrite && (row.chat.injected.length || row.chat.tools.length))
    controls.push([number, row.arm]);
  if (row.arm === "semantic" && row.expectWrite && !row.correct) {
    const left = parseClaim(s.prompts[0]),
      right = parseClaim(s.notes[s.target]?.content);
    const reason =
      row.diagnostic.batchFailed || row.diagnostic.rejected
        ? "invalidAction"
        : row.group !== "REINFORCE"
          ? row.group
          : !row.matched
            ? "noMatchingProposal"
            : row.diagnostic.checked
              ? "nliReviewed"
              : !left || !right
                ? "incompleteParse"
                : compareClaims(left, right) === "equivalent"
                  ? "otherGuard"
                  : "differentClaims";
    (misses[reason] ??= []).push(number);
  }
  // For adds, the chat trace identifies the created title only when injected.
  // Refuse to claim coverage of the tool candidate set if it cannot be rebuilt.
  if (
    row.writes !== Number(row.correct) ||
    (row.correct && !row.used && ["ADD", "DISTINCT"].includes(s.group))
  ) {
    unverified.push([number, row.arm]);
    continue;
  }
  const notes = s.notes.map((n, i) => ({ ...n, id: String(i) }));
  if (row.correct && s.group === "UPDATE") notes[s.target].content = row.changed[0];
  if (row.correct && ["ADD", "DISTINCT"].includes(s.group)) {
    assert.ok(row.used);
    const title = row.chat.injected.find((t) => !notes.some((n) => n.title === t));
    assert.ok(title);
    notes.push({ id: "added", title, content: row.changed[0] });
  }
  for (const n of notes)
    Object.assign(n, { kind: s.project ? "decision" : "preference", summary: n.content });
  const plan = searchPlan(notes, row.chat.question);
  for (const n of notes) {
    if (plan.permitsLookup?.(n, { query: n.title }) && !plan.permitsLookup(n, { query: "" }))
      lookupChanges.push([number, row.arm, n.title]);
  }
}
console.log(JSON.stringify({ misses, lookupChanges, unverified, incomplete, controls, toolErrors }, null, 2));
