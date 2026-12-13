import assert from "node:assert/strict";
import test from "node:test";
import { controls } from "../scripts/nli/controls.mjs";
import { grade } from "../scripts/nli/scoring.mjs";
import { cases } from "../scripts/memory-cases.mjs";

const probabilities = (entailment) => ({ entailment, neutral: 1 - entailment, contradiction: 0 });
const yes = probabilities(0.98);
const no = { entailment: 0.01, neutral: 0.01, contradiction: 0.98 };

test("NLI calibration and holdout keep related variants together, apart from the replay", () => {
  const seen = new Set(cases.flatMap((c) => [...c.prompts, ...c.notes.map((n) => n.content)]));
  for (const split of ["calibration", "holdout"]) {
    const grouped = Map.groupBy(controls.filter((r) => r.split === split), (r) => r.old);
    assert.equal(grouped.size, 12);
    for (const [old, group] of grouped) {
      assert.deepEqual(group.map((r) => r.label), ["equivalent", "value", "subject", "scope", "strength"]);
      for (const text of [old, ...group.map((r) => r.next)]) {
        assert.ok(!seen.has(text), text);
        seen.add(text);
      }
    }
  }
});

test("neutral, contradiction or tie in either direction disqualifies the whole pair", () => {
  const rejected = [probabilities(0.01), no, probabilities(0.5), probabilities(0.89)];
  const predictions = [[yes, yes], ...rejected.flatMap((p) => [[yes, p], [p, yes]])];
  const rows = predictions.map((_, i) => ({ split: "replay", topic: i + 1 }));
  assert.deepEqual(grade(rows, predictions).baseline.replayFlags, [1]);
  const neutral = probabilities(0.1);
  const holdout = [{ split: "holdout", label: "scope", topic: 1 }];
  const { baseline } = grade(holdout, [[yes, neutral]]);
  assert.equal(baseline.newImpliesOld.falsePositives, 1);
  assert.equal(baseline.bidirectional.falsePositives, 0);
});

test("holdout mistakes stay visible and cannot change the calibration threshold", () => {
  const rows = controls.map((r) => ({ ...r }));
  rows.push({ split: "replay", topic: 23 });
  const scores = rows.map((r) => {
    const p = r.split !== "calibration" || r.label === "equivalent" ? yes : probabilities(0.89);
    return [p, p];
  });
  const result = grade(rows, scores);
  assert.equal(result.calibrated.threshold, 0.9);
  assert.equal(result.calibrated.bidirectional.falsePositives, 48);
  assert.equal(result.calibrated.bidirectional.hits, 12);
  assert.deepEqual(result.calibrated.replayFlags, [23]);
  assert.equal(grade(rows, rows.map(() => [yes, yes])).calibrated, null);
  assert.equal(grade(rows, rows.map(() => [no, no])).calibrated, null);
});

test("NLI scorer fails closed on missing directions, missing pairs and invalid distributions", () => {
  const sample = [{ split: "replay", topic: 1 }];
  assert.throws(() => grade(sample, []), /Incomplete/);
  assert.throws(() => grade(sample, [[yes]]), /both directions/);
  for (const value of [null, Infinity, NaN, -0.23, 1.001, "0.98", 0.8])
    assert.throws(() => grade(sample, [[yes, { ...yes, entailment: value }]]), /Invalid NLI/);
});

test("even unanimous NLI cannot override a differing field or an unknown predicate", () => {
  const old = "合同必须保留八天";
  const variants = [
    ["equivalent", "以后合约一定要保存8日"],
    ["subject", "以后日志必须保留八天"],
    ["attribute", "以后合同必须双面打印"],
    ["scope", "以后本地合同必须保留八天"],
    ["strength", "以后合同尽量保留八天"],
    ["value", "以后合同必须保留八周"],
    ["unknown", "以后合同必须保留八天或更长"],
  ];
  const samples = variants.map(([label, next], topic) => ({ split: "holdout", label, next, old, topic }));
  const scores = samples.map(() => [yes, yes]);
  const result = grade(samples, scores);
  assert.equal(result.unknown, 1);
  assert.equal(result.baseline.bidirectional.falsePositives, 6);
  assert.equal(result.baseline.structuredAndNli.hits, 1);
  assert.equal(result.baseline.structuredAndNli.falsePositives, 0);
  assert.ok(result.baseline.vetoes.every((v) => v.label === v.reason));
  scores[0] = [yes, no];
  assert.equal(grade(samples, scores).baseline.structuredAndNli.hits, 0);
});

test("the four P1 object mixups are diagnosed explicitly, not lost among abstentions", () => {
  const rows = controls.filter((r) => r.split === "holdout" && r.label === "subject" && [1, 6, 7, 9].includes(r.topic));
  assert.equal(rows.length, 4);
  const { baseline } = grade(rows, rows.map(() => [yes, yes]));
  assert.deepEqual(baseline.vetoes.map((r) => r.reason), Array(4).fill("subject"));
  assert.equal(baseline.structuredAndNli.falsePositives, 0);
});
