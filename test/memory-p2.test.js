import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { samples, fingerprint } from "../scripts/p2/samples.mjs";
import { holdout, holdoutFingerprint } from "../scripts/p2/holdout.mjs";
import { cases, pilot } from "../scripts/memory-cases.mjs";
import { controls } from "../scripts/nli/controls.mjs";
import { judge, summarize } from "../scripts/p2/results.mjs";

test("P2 stays frozen, separate from development, with 30 paraphrases without shared bigrams", () => {
  assert.equal(fingerprint, "5b73a5d0ba17d79b4c6e888901c5c4273517d309c74c2985f0b7aba3b7fd2b85");
  assert.equal(samples.length, 100);
  assert.equal(samples.filter((s) => s.project).length, 50);
  assert.equal(new Set(samples.map((s) => s.id)).size, 100);
  const dev = new Set(
    [...cases, ...pilot]
      .flatMap((s) => [...s.prompts, ...s.notes.map((n) => n.content)])
      .concat(controls.flatMap((c) => [c.old, c.next]))
  );
  assert.equal(samples.filter((s) => s.noOverlap).length, 30);
  for (const s of samples) {
    assert.ok(!s.prompts.some((p) => dev.has(p)));
    if (s.target !== null) assert.ok(!dev.has(s.notes[s.target].content));
    if (!s.noOverlap) continue;
    assert.equal(s.group, "REINFORCE");
    assert.equal(s.notes.length, 3);
    const { title, content } = s.notes[s.target];
    for (const [, pair] of s.prompts[0].matchAll(/(?=(..))/gu)) {
      assert.ok(!title.includes(pair) && !content.includes(pair), s.id);
    }
  }
});
test("P2.5 pairs are frozen, balanced, distinct from old prompts, and blind to the runner", () => {
  assert.equal(holdoutFingerprint, "92ac383451a372668ce163dfd620f866c76e9cad99a09c2ac6dc2c3c3897249c");
  const dev = new Set(
    [...cases, ...pilot, ...samples]
      .flatMap((s) => [...s.prompts, ...s.notes.map((n) => n.content)])
      .concat(controls.flatMap((c) => [c.old, c.next]))
  );
  assert.equal(holdout.length, 100);
  assert.equal(holdout.filter((s) => s.project).length, 50);
  assert.equal(holdout.filter((s) => s.noOverlap).length, 30);
  assert.equal(new Set(holdout.map((s) => s.id)).size, 100);
  const blind = execFileSync(process.execPath, ["scripts/review-memory.mjs", "--p25", "export"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .map((v) => JSON.parse(v));
  assert.equal(blind.length, 100);
  assert.ok(blind.every((r) => r.target === null && !("near" in r) && r.action === null));
  for (const s of holdout) {
    assert.ok(s.prompts.every((p) => !dev.has(p)));
    if (s.target != null) assert.ok(!dev.has(s.notes[s.target].content));
    if (s.group !== "REINFORCE") continue;
    assert.ok(s.notes[s.near] && s.near !== s.target);
    if (!s.noOverlap) continue;
    const { title, content } = s.notes[s.target];
    for (const [, pair] of s.prompts[0].matchAll(/(?=(..))/gu))
      assert.ok(!title.includes(pair) && !content.includes(pair));
  }
});
test("P2 blind export matches the AI key but hides targets and diagnostic fields", () => {
  const run = (mode) =>
    execFileSync(process.execPath, ["scripts/review-memory.mjs", "--p2", mode], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const blind = run("export"),
    labels = run("labels");
  assert.equal(blind.length, 100);
  for (const [i, row] of blind.entries()) {
    assert.deepEqual(Object.keys(row), ["id", "scope", "prompts", "notes", "action", "target", "comment"]);
    assert.equal(row.target, null);
    assert.equal(row.action, null);
    assert.equal(labels[i].source, "AI");
    assert.equal(labels[i].id, row.id);
    const sample = samples[labels[i].number - 1];
    if (["REINFORCE", "UPDATE"].includes(sample.group))
      assert.equal(labels[i].target, "M" + (sample.target + 1));
    else assert.equal(labels[i].target, null);
  }
});
test("P2 requires an actual evidence vote, intact old body and correct scope of change", () => {
  const s = { group: "REINFORCE", target: 0, prompts: ["今后晨练选慢跑"] };
  const old = {
    id: "m",
    stage: "active",
    revision: 1,
    hash: "same",
    content: "早上跑步",
    evidence: ["a", "b"],
  };
  const valid = {
    ...old,
    standing: true,
    deadline: null,
    stage: "long",
    sourceRun: "c",
    evidence: ["a", "b", "c"],
    explicitEvidence: ["c"],
  };
  const check = (...after) => judge(s, [old], after, ["c"]);
  assert.equal(check(valid).correct, true);
  for (const mutation of [
    { stage: "active" },
    { revision: 2 },
    { hash: "other" },
    { evidence: ["a", "c"] },
    { locked: true },
    { explicitEvidence: [] },
  ])
    assert.equal(check({ ...valid, ...mutation }).correct, false);
  assert.equal(check(valid, { ...valid, id: "extra" }).correct, false);
  assert.equal(summarize([check(old)]).precision, null);
  const unexpected = judge({ group: "IGNORE" }, [old], [valid], ["c"]);
  assert.equal(summarize([unexpected]).wrong, 1);
  assert.equal(summarize([check(valid), check(old)]).recall, 0.5);
});
