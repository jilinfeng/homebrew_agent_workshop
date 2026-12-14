import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { samples, fingerprint } from "../scripts/p2/samples.mjs";
import { holdout, holdoutFingerprint } from "../scripts/p2/holdout.mjs";
import { holdout as p3, holdoutFingerprint as p3Fingerprint } from "../scripts/p2/p3.mjs";
import { holdout as p35, holdoutFingerprint as p35Fingerprint } from "../scripts/p2/p35.mjs";
import { holdout as p35b, holdoutFingerprint as p35bFingerprint } from "../scripts/p2/p35b.mjs";
import { holdout as p4, holdoutFingerprint as p4Fingerprint } from "../scripts/p2/p4.mjs";
import { contrast, contrastFingerprint } from "../scripts/p2/p4-contrast.mjs";
import { holdout as p45, holdoutFingerprint as p45Fingerprint } from "../scripts/p2/p45.mjs";
import { contrast as extra, contrastFingerprint as extraFingerprint } from "../scripts/p2/p45-contrast.mjs";
import { events, eventFingerprint } from "../scripts/p2/p45-events.mjs";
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
for (const [flag, data, digest, previous] of [
  ["--p25", holdout, holdoutFingerprint, []],
  ["--p3", p3, p3Fingerprint, holdout],
  ["--p35", p35, p35Fingerprint, [...holdout, ...p3]],
  ["--p35b", p35b, p35bFingerprint, [...holdout, ...p3, ...p35]],
  ["--p45", p45, p45Fingerprint, [...holdout, ...p3, ...p35, ...p35b, ...p4, ...contrast]],
  ["--p4", p4, p4Fingerprint, [...holdout, ...p3, ...p35, ...p35b]],
])
  test(flag + " pairs stay frozen, balanced, distinct from old prompts, and blind to the runner", () => {
    const holdout = data;
    assert.equal(
      digest,
      {
        "--p25": "92ac383451a372668ce163dfd620f866c76e9cad99a09c2ac6dc2c3c3897249c",
        "--p3": "ad2e2d5657e52a39fff4b5294810745aeea32c61252d4e42d17861fccba0a6a3",
        "--p45": "56d0a6e0f629c920bd3128766c3b0755d14e8c93e34352a41fa3aaa5c57c8064",
        "--p4": "8cb4b9cfcc613d4f41714055ad5e8b7e0782e2b2576df45b3ab9b627e53bb85d",
        "--p35b": "c7a8e5fd4299cb50d6d545341a43c4fc34f53fce2e1f03c6f8b22c31f7e66808",
        "--p35": "a8de95f0e554805c13e2b2aeb883e6738399aed3aeb071e2ebb59239665455dd",
      }[flag]
    );
    const dev = new Set(
      [...cases, ...pilot, ...samples, ...previous]
        .flatMap((s) => [...s.prompts, ...s.notes.map((n) => n.content)])
        .concat(controls.flatMap((c) => [c.old, c.next]))
    );
    assert.equal(holdout.length, 100);
    assert.equal(holdout.filter((s) => s.project).length, 50);
    assert.equal(holdout.filter((s) => s.noOverlap).length, 30);
    assert.equal(holdout.filter((s) => s.group === "REINFORCE").length, 40);
    assert.equal(holdout.filter((s) => ["IGNORE", "CONFLICT"].includes(s.group)).length, 20);
    assert.equal(new Set(holdout.map((s) => s.id)).size, 100);
    const blind = execFileSync(process.execPath, ["scripts/review-memory.mjs", flag, "export"], {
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
      assert.notEqual(s.notes[s.near].content, s.notes[s.target].content);
      if (!s.noOverlap) continue;
      const { title, content } = s.notes[s.target];
      for (const [, pair] of s.prompts[0].matchAll(/(?=(..))/gu))
        assert.ok(!title.includes(pair) && !content.includes(pair));
    }
  });
for (const [name, data, digest, expected, prior] of [
  [
    "P4",
    contrast,
    contrastFingerprint,
    "aea306a714ea217090d976c3c0b5d09a1e978e0e118a7c1a2d1310a748f13a23",
    [],
  ],
  [
    "P4.5",
    extra,
    extraFingerprint,
    "7f70ecd23d7163874a7e0afcb6ec1d7123396ee94af16f7167a87e23f0f28b1c",
    [...contrast, ...p45],
  ],
])
  test(name + " contrast stays independent and balanced across four negative variants", () => {
    const contrast = data;
    assert.equal(digest, expected);
    const previous = new Set(
      [...cases, ...pilot, ...samples, ...holdout, ...p3, ...p35, ...p35b, ...p4, ...prior]
        .flatMap((s) => [...s.prompts, ...s.notes.map((n) => n.content)])
        .concat(controls.flatMap((c) => [c.old, c.next]))
    );
    assert.equal(new Set(contrast.map((s) => s.id)).size, 80);
    for (const variant of ["equivalent", "value", "scope", "subject", "strength"])
      assert.equal(contrast.filter((s) => s.variant === variant).length, 16);
    for (const s of contrast) {
      assert.ok(!previous.has(s.prompts[0]), s.prompts[0]);
      assert.ok(!previous.has(s.notes[0].content), s.notes[0].content);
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

test("post-fix event pairs use fresh examples and the same old note for each pair", () => {
  assert.equal(eventFingerprint, "840861589e51615fbbc012e97e3d7624e551fecf71cad0a29abfda9b5658f14c");
  const previous = new Set(
    [...cases, ...pilot, ...samples, ...holdout, ...p3, ...p35, ...p35b, ...p4, ...contrast, ...p45, ...extra]
      .flatMap((s) => [...s.prompts, ...s.notes.map((n) => n.content)])
      .concat(controls.flatMap((c) => [c.old, c.next]))
  );
  assert.equal(new Set(events.map((s) => s.id)).size, 80);
  for (const [i, s] of events.entries()) {
    assert.ok(!previous.has(s.prompts[0]) && !previous.has(s.notes[0].content));
    assert.equal(s.group, i % 2 ? "IGNORE" : "REINFORCE");
    if (i % 2) assert.deepEqual(s.notes, events[i - 1].notes);
  }
});
