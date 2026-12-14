import assert from "node:assert/strict";
import test from "node:test";
import { third } from "../scripts/p5-memory/cases-c.mjs";
import { second } from "../scripts/p5-memory/cases-b.mjs";
import { first, probes } from "../scripts/p5-memory/cases.mjs";
import { evaluate } from "../scripts/p5-memory/metrics.mjs";
import { samples } from "../scripts/p2/samples.mjs";
import { cases, pilot } from "../scripts/memory-cases.mjs";

for (const [name, set, hash] of [
  ["A", first, "e58b5387d875c3b9192a8efa53bde38fbc2ace44cf1d35c12171d0d76be8b640"],
  ["C", third, "9a1bd71d32c0ed934ebc6ea32a77fbf9279c44ebd3fce60a083a9839dcd479e6"],
  ["B", second, "eadcd391a39f1ef57d7aa3beaa8cacf46b37d973ff6bbb60bf6738fc45718e70"],
])
  test("P5 " + name + " freezes the library targets and related/unrelated split", async () => {
    const { notes, probes, fingerprint } = set;
    assert.equal(fingerprint, hash);
    const old = [...cases, ...pilot, ...samples];
    for (const name of [
      "holdout",
      "p3",
      "p35",
      "p35b",
      "p4",
      "p4-contrast",
      "p45",
      "p45-events",
      "p45-contrast",
    ]) {
      const data = await import("../scripts/p2/" + name + ".mjs");
      old.push(...(data.holdout ?? data.events ?? data.contrast));
    }
    const previous = new Set(old.flatMap((s) => [...s.prompts, s.query, ...s.notes.map((n) => n.content)]));
    for (const batch of [first, second, third]) {
      if (batch === set) continue;
      for (const p of batch.probes) previous.add(p.query);
      for (const n of batch.notes) previous.add(n.content);
    }
    assert.equal(new Set(probes.map((p) => p.id)).size, 180);
    assert.equal(new Set(notes.map((n) => n.title)).size, 40);
    assert.equal(notes.filter((n) => n.personal).length, 20);
    for (const n of notes) assert.ok(!previous.has(n.content));
    for (const p of probes) {
      assert.ok(!previous.has(p.query));
      assert.ok(p.expected.every((title) => notes.some((n) => n.title === title)));
    }
    for (const [key, size] of [
      ["explicit", 40],
      ["implicit", 40],
      ["common", 40],
      ["hard", 40],
      ["neutral", 10],
      ["multi", 10],
    ])
      assert.equal(probes.filter((p) => p.group === key).length, size);
  });

test("P5 distinguishes extra and missing notes, outages and ordering", () => {
  const rows = probes.map((p) => ({ id: p.id, hits: p.expected, available: true, style: true, ms: 1 }));
  const positive = rows.find((r) => r.hits.length === 1);
  positive.hits = ["附带条目", ...positive.hits];
  rows.find((r) => r.hits.length === 0).available = false;
  rows.find((r) => r.hits.length === 0 && r.available).hits = ["误召回"];
  rows.find((r) => r.hits.length === 2 && r !== positive).hits = [];
  assert.deepEqual(evaluate(rows).summary, {
    exact: 176,
    first: 79,
    allTargets: 89,
    extra: 1,
    unrelated: 1,
    style: 180,
    unavailable: 1,
    p95: 1,
  });
  assert.throws(() => evaluate(rows.toReversed()));
});
