import test from "node:test";
import assert from "node:assert/strict";
import { outputGuidance } from "../src/workbench/chat/prompt.js";
import { clauseLeaders } from "../src/knowledge/query.js";
import { fuse } from "../src/knowledge/retrieve.js";
import { posting } from "../src/knowledge/index.js";
import { stability, retestUrl, reviewCounts } from "../src/admin/evaluation-quality.js";
import catalog from "../src/admin/evaluation-catalog.json" with { type: "json" };

test("final summaries retain exclusions and style instructions cannot create facts", () => {
  assert.match(outputGuidance("只写一句最终需求", "zh-CN"), /排除项/);
  assert.match(outputGuidance("只写推广文案", "zh-CN"), /亲历/);
  assert.match(outputGuidance("只写推广文案", "zh-CN"), /逐项检查/);
  assert.match(outputGuidance("请给我业主报告", "zh-CN"), /客户反馈/);
  assert.match(outputGuidance("给带窗的房子写宣传稿", "zh-CN"), /不从窗型/);
  assert.equal(outputGuidance("你好", "zh-CN"), "");
});

test("an explicit second question keeps a separate hit within the original quota", () => {
  const rows = ["起飞 时间", "登机 地点", "延误"].map(posting);
  assert.deepEqual([...clauseLeaders(rows, "起飞时间？登机地点？", 3, 4)], [0, 1]);
  assert.equal(clauseLeaders(rows, "起飞时间", 3, 4).size, 0);
  const hit = (id, score, ordinal = 0) => ({ document_id: id, revision_id: id, ordinal, score });
  const high = Array.from({ length: 8 }, (_, i) => hit("f" + i, 1 - i / 20));
  const rare = { ...hit("g", 0.1), clause: true };
  const chosen = fuse([...high, rare], high);
  assert.ok(chosen.some((r) => r.document_id === "g"));
  assert.ok(chosen.length <= 7);
  for (const flag of ["setupPrevious", "comparePrevious"]) {
    const lead = { ...hit("g", 1, 3), [flag]: true };
    const result = fuse(high, [lead, hit("g", 0.1, 2)]);
    assert.ok(result.some((r) => r.document_id === "g" && r.ordinal === 2));
    assert.ok(!fuse(high, [lead, hit("other", 0.1, 2)]).some((r) => r.document_id === "g" && r.ordinal === 2));
  }
});

test("review results stay separate, missing labels are not failures, both arms retest once", () => {
  const report = {
    ...catalog.memory,
    id: "base",
    mode: "local",
    cases: [
      { id: "08", arm: "semantic", points: [15], facts: { result: "fail" } },
      { id: "08", arm: "basic", points: [15] },
      { id: "02", arm: "basic", status: "precondition" },
      { id: "12", arm: "semantic", status: "pending" },
    ],
  };
  assert.deepEqual(reviewCounts(report, "facts"), { pass: 0, fail: 1, pending: 1 });
  assert.equal(
    retestUrl(report, ["08-basic", "08-semantic", "12-semantic"]),
    "/admin/evaluations?suite=memory&base=base&retest=08#live-job",
  );
  assert.equal(retestUrl({ ...report, mode: "mock" }, ["08-semantic"]), null);
});
test("stability excludes missing receipts, changed corpora, mocks and review-only duplicates", () => {
  const row = { id: "32", status: "completed", read: true, cited: true };
  const target = {
    ...catalog.knowledge,
    mode: "local",
    revision: "abcdef0",
    version: "v0.8.2",
    batch: 1,
    cases: [row],
  };
  const second = { ...target, batch: 2, cases: [{ ...row, cited: false }] };
  assert.deepEqual(
    stability(target, [
      target,
      second,
      { ...second, batch: 3, cases: [{ ...row, review: { result: "pass" } }] },
      { ...second, batch: 4, revision: "other" },
      { ...second, batch: 5, mode: "mock" },
      { ...second, batch: 6, corpusContent: "other" },
      { ...target, batch: 7, cases: [{ id: "32", status: "pending" }] },
      { ...target, batch: 8, cases: [{ id: "32", status: "error" }] },
    ]),
    [{ id: "32", runs: 3, read: 2, cited: 1, errors: 1 }],
  );
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const quality = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, ["scripts/evaluations/quality.mjs", ...args], { stdio: ["ignore", "pipe", "pipe"] }),
  );
test("frozen holdout hides criteria and rejects changed labels or mixed sets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evaluation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "form.json");
  const prompts = quality("prompts", "holdout"),
    form = quality("rubric", "holdout");
  assert.equal(prompts.cases.length, 8);
  assert.equal(prompts.digest, form.digest);
  assert(prompts.cases.every((c) => !Object.hasOwn(c, "criterion")));
  form.source = "ai";
  form.items[0].result = "fail";
  writeFileSync(path, JSON.stringify(form));
  const report = quality("score", "holdout", path);
  assert.deepEqual(report.failed, ["H01"]);
  assert.equal(report.pending.length, 7);
  assert.throws(() => quality("score", "regression", path));
  form.items.reverse();
  writeFileSync(path, JSON.stringify(form));
  assert.throws(() => quality("score", "holdout", path));
});
test("an abstention review preserves coverage, excludes raw text and is bound to the original report", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evaluation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "form.json");
  const input = "docs/plan/评测样例/079-w7-b2.json";
  const form = quality("review", input);
  form.source = "human";
  form.items["33"].result = "fail";
  form.note = "private";
  writeFileSync(path, JSON.stringify(form));
  const report = quality("apply", input, path);
  assert.deepEqual(report.cases[32].review, { source: "human", result: "fail" });
  assert.equal(report.cases[33].review, undefined);
  assert(!JSON.stringify(report).includes("private"));
  form.digest = "tampered";
  writeFileSync(path, JSON.stringify(form));
  assert.throws(() => quality("apply", input, path));
});

test("a boosted unrelated example cannot replace both halves of a version comparison", () => {
  const hit = (document_id, ordinal, score) => ({ document_id, revision_id: document_id, ordinal, score });
  const first = hit("intro", 1, 1);
  const topic = { ...hit("ref", 1, 0.94), compareNext: true };
  const pair = hit("ref", 2, 0.92);
  const list = hit("ref", 10, 0.9);
  const base = [first, topic, pair, list];
  const result = fuse(base, [{ ...list, score: 1 }], ["intro", "ref"]);
  assert.deepEqual(
    result
      .filter((r) => r.document_id === "ref")
      .map((r) => r.ordinal)
      .sort((a, b) => a - b),
    [1, 2, 10],
  );
});

test("listing rewrites retain the fact boundary even when the follow-up omits the subject", () => {
  for (const text of ["房源有露台和厨房，请拟宣传稿", "换一版表达。", "再写一版", "换种说法", "帮我改写上一段"]) {
    const guidance = outputGuidance(text, "zh-CN");
    assert.match(guidance, /上一版是草稿/);
    assert.match(guidance, /布局、用途或效果/);
  }
  assert.match(outputGuidance("Rephrase the previous draft", "en"), /earlier drafts/);
  assert.doesNotMatch(outputGuidance("只列出房源的面积", "zh-CN"), /邀约或提问/);
  assert.equal(outputGuidance("帮我写一句给业主的到访确认短信。", "zh-CN"), "");
});
