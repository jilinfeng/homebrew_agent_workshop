// Optional diagnostic only. Assume the action is REINFORCE. Rank all old
// bodies by the weaker direction without passing labels, titles or IDs to NLI.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

export function rank(python, model, inputs) {
  const pairs = inputs.flatMap(({ prompt, notes }) => notes.map((old) => [old, prompt]));
  const script = fileURLToPath(new URL("../nli/predict.py", import.meta.url));
  const { scores, stats } = JSON.parse(
    execFileSync(python, ["-I", script, model], {
      input: JSON.stringify(pairs),
      encoding: "utf8",
      env: { TOKENIZERS_PARALLELISM: "false" },
    })
  );
  assert.equal(scores.length, pairs.length);
  let offset = 0;
  const indices = inputs.map(({ notes }) => {
    const values = scores.slice(offset, offset + notes.length).map((pair) => {
      assert.equal(pair.length, 2);
      assert.ok(pair.every((p) => Number.isFinite(p.entailment) && p.entailment >= 0 && p.entailment <= 1));
      return Math.min(...pair.map((p) => p.entailment));
    });
    offset += notes.length;
    return values.indexOf(Math.max(...values));
  });
  return { indices, stats };
}
