// Offline only. Score fixed synthetic controls plus optional unverified claims
// from the frozen benchmark. No workspace messages or model actions are sent.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { cases } from "../memory-cases.mjs";
import { controls } from "./controls.mjs";
import { grade } from "./scoring.mjs";

const [python, model, dir] = process.argv.slice(2);
if (!python || !model) throw Error("Usage: node scripts/nli/evaluate.mjs <python> <model-dir> [frozen-dir]");
const script = (path) => fileURLToPath(new URL(path, import.meta.url));
const samples = [...controls];
if (dir) {
  // The scorer verifies the manifest and checks action, target and validator
  // outcome. Keep newly verified structured matches in the replay cohort
  // so the original P1 inputs and dataset digest stay comparable.
  const output = execFileSync(process.execPath, [script("../compare-memory.mjs"), "score", "full", dir], {
    encoding: "utf8",
  });
  const summary = JSON.parse(output.split("\n").find((s) => s.startsWith('{"arm":"semantic"')));
  if (summary.invalid) throw Error("Invalid frozen responses");
  const topics = [...(summary.missedCases.unverifiedClaim ?? []), ...summary.structuredMatches];
  for (const topic of topics.sort((a, b) => a - b)) {
    const { prompts, notes, group } = cases[topic - 1];
    if (group !== "REINFORCE" || prompts.length !== 1) throw Error("Unexpected replay sample");
    samples.push({ split: "replay", topic, old: notes.find((n) => n.id === "expected").content, next: prompts[0] });
  }
}

// Compare the verbatim pair with a separate ablation of the synthetic
// durability marker. Never discard a condition from an actual memory.
const raw = samples.map(({ old, next }) => [old, next]);
const withoutMarker = raw.map(([old, next]) => {
  if (!/^(以后|今后).+/u.test(next)) throw Error("Expected a synthetic future marker");
  return [old, next.slice(2)];
});
const { stats, scores } = JSON.parse(
  execFileSync(python, ["-I", script("./predict.py"), model], {
    input: JSON.stringify([...raw, ...withoutMarker]),
    encoding: "utf8",
    env: { TOKENIZERS_PARALLELISM: "false" },
    stdio: ["pipe", "pipe", "inherit"],
  })
);
const report = {
  stats,
  dataset: createHash("sha256").update(JSON.stringify(samples)).digest("hex"),
  verbatim: grade(samples, scores.slice(0, samples.length)),
  withoutMarker: grade(samples.map((s, i) => ({ ...s, next: withoutMarker[i][1] })), scores.slice(samples.length)),
};
console.log(JSON.stringify(report, null, 2));
