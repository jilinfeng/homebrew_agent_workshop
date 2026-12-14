// Local verifier only. Force a single target (including for the negatives).
// The inference service receives no labels or case identifiers.
import assert from "node:assert/strict";
import { probes } from "./p75-holdout.mjs";
import { semanticGroups, semanticRequest, reviewedActions } from "../../src/capabilities/memory-semantic.js";

assert.ok(process.env.MEMORY_NLI_SOCKET);
globalThis.fetch = () => {
  throw Error("Local verification only");
};
const results = [];
for (const [title, content, positive, negative] of probes) {
  for (const text of [positive, negative]) {
    const groups = semanticGroups([{ prompt: "以后" + text, run_id: "new", created_at: new Date(0) }], null);
    const note = {
      id: "a",
      kind: "preference",
      revision: 1,
      title,
      content,
      sourceRun: "old",
      locked: false,
    };
    const plan = semanticRequest("deepseek", "stub", groups, [note]);
    assert.equal(plan?.catalog[0].full, true);
    const diagnostics = {};
    const response = { actions: [{ op: "REINFORCE", target: "M1", refs: ["S1"] }] };
    const writes = await reviewedActions(
      { finish_reason: "stop", message: { content: JSON.stringify(response) } },
      plan,
      diagnostics,
    );
    assert.ok(!diagnostics.unavailable);
    assert.ok(writes.length <= 1);
    const [entry] = writes;
    if (entry) {
      assert.equal(entry.content, content);
      assert.equal(entry.id, note.id);
      assert.deepEqual(entry.explicitRuns, ["new"]);
    }
    results.push({
      content,
      text,
      expected: text === positive,
      accepted: !!entry,
      checked: !!diagnostics.checked,
    });
  }
}
const correct = results.filter((r) => r.expected && r.accepted).length;
const falseAccepts = results.filter((r) => !r.expected && r.accepted).length;
console.log(JSON.stringify({ pairs: probes.length, correct, falseAccepts, results }, null, 2));
assert.equal(falseAccepts, 0);
