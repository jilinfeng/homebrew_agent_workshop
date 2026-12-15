import { offlineReport } from "../src/admin/offline-evaluation.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { knowledgeReport, knowledgeStats } from "../src/admin/knowledge-report.js";
import { comparison, retestPlan } from "../src/admin/evaluation.js";
import { memoryReport, summarize } from "../src/admin/memory-report.js";

const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const sample = (name) => read(new URL("../docs/plan/评测样例/" + name + ".json", import.meta.url));
const first = knowledgeReport(sample("079-w7-b1"));
const last = knowledgeReport(sample("079-w7-b2"));
const local = memoryReport(sample("079-local"));
const production = memoryReport(sample("079-production"));

test("historical comparisons retain offsets and distinguish unknown review from correct content", () => {
  for (const [report, tokens, p95] of [
    [first, 237528, 9005],
    [last, 242655, 8473],
  ]) {
    assert.deepEqual(knowledgeStats(report), {
      completed: 40,
      errors: 0,
      positive: 32,
      read: 31,
      cited: 31,
      reviewed: 0,
      correctCited: 0,
      negative: 8,
      verified: 0,
      rejected: 0,
      waiting: 8,
      p95,
      samples: 40,
      tokens,
      missing: 0,
    });
  }
  const { reasons, rows } = comparison(first, last);
  assert.ok(reasons.includes("缺少语料摘要"));
  assert.deepEqual(
    rows.filter((r) => r.changed.length).map((r) => [r.row.id, r.change, r.changed.length]),
    [
      ["24", "improved", 2],
      ["32", "regressed", 2],
    ],
  );
  assert.equal(rows.filter((r) => r.change === "unpaired").length, 8);
  assert.ok(comparison(last, { ...last, questions: "f".repeat(64) }).rows.every((r) => r.change === "unpaired"));
  assert.ok(comparison(last, { ...last, mode: "mock" }).rows.every((r) => r.change === "unpaired"));
  assert.ok(comparison(last, last).reasons.some((s) => s.includes("重复")));
  const memory = comparison(memoryReport(sample("075-local")), local);
  assert.deepEqual(
    memory.rows.filter((r) => r.change !== "same").map((r) => [r.row.id, r.change]),
    [
      ["01", "regressed"],
      ["04", "improved"],
    ],
  );
  assert.equal(comparison(local, production).rows.filter((r) => r.change === "unpaired").length, 22);
  assert.throws(() => comparison(last, production));
});

test("strict W7 allowlist rejects invalid identifiers, totals, contradictory coverage and private content", () => {
  for (const mutate of [
    (d) => d.cases.pop(),
    (d) => (d.cases[1] = d.cases[0]),
    (d) => (d.cases[0].id = "00"),
    (d) => (d.cases[0].id = "41"),
    (d) => (d.cases[0].read = false),
    (d) => (d.cases[0].tokens = -1),
    (d) => (d.cases[0].ms = 1.2),
    (d) => (d.cases[0].status = "pending"),
    (d) => (d.cases[32].read = true),
    (d) => (d.cases[0].answer = "private"),
    (d) => (d.cases[0].review = { source: "ai", result: "fail", notes: "raw" }),
    (d) => (d.cases[0].review = { source: "none", result: "pass" }),
    (d) => (d.model = "private"),
    (d) => (d.route = "D"),
    (d) => (d.version = "v1"),
    (d) => (d.revision = "bad"),
    (d) => (d.questions = "raw"),
    (d) => (d.anchors = null),
    (d) => (d.batch = 0),
    (d) => (d.endpoint = "private"),
  ]) {
    const data = structuredClone(first);
    mutate(data);
    assert.throws(() => knowledgeReport(data));
  }
});

test("partial W7 run counts errors separately, distinguishes missing usage from zero and separates review sources", () => {
  const cases = first.cases.map(({ id }) => ({ id, status: "pending" }));
  cases[0] = { ...first.cases[0], ms: null, tokens: null, review: { source: "human", result: "pass" } };
  cases[1] = { id: "02", status: "error", reason: "unknown" };
  cases[32] = { ...first.cases[32], ms: 0, tokens: 0, review: { source: "ai", result: "fail" } };
  const data = knowledgeReport({ ...first, cases });
  assert.deepEqual(knowledgeStats(data), {
    completed: 2,
    errors: 1,
    positive: 1,
    read: 1,
    cited: 1,
    reviewed: 1,
    correctCited: 1,
    negative: 1,
    verified: 0,
    rejected: 1,
    waiting: 0,
    p95: 0,
    samples: 1,
    tokens: 0,
    missing: 2,
  });
  const other = structuredClone(data);
  other.cases[32].review = { source: "human", result: "pass" };
  assert.equal(comparison(data, other).rows[32].change, "unpaired");
  assert.equal(comparison(data, other).rows[1].change, "unpaired");
  assert.throws(() =>
    knowledgeReport({ ...data, cases: [{ id: "01", status: "error", reason: "raw" }, ...cases.slice(1)] }),
  );
});

test("retest plan contains only eligible unique pairs, no answers or traces", () => {
  for (const keys of [[], ["02-basic", "02-basic"], ["01-basic"], ["02"], ["02-semantic", "99-basic"]])
    assert.throws(() => retestPlan(production, keys));
  const plan = retestPlan({ ...production, extra: "private" }, ["02-semantic", "02-basic"]);
  assert.deepEqual(plan.items, ["02-basic", "02-semantic"]);
  assert(!JSON.stringify(plan).includes("private"));
  assert(!("cases" in plan));
});

test("isolated mock handoff reimports 02, 24, 32, cannot overwrite or mix batches", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "eval-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = join(root, "plan.json");
  const run = (out, action = "mock", source = "-") =>
    execFileSync(process.execPath, ["scripts/evaluation-retest.mjs", action, plan, source, "v0.8.0", "2", out], {
      stdio: "pipe",
    });
  for (const [data, keys] of [
    [production, ["02-basic", "02-semantic"]],
    [last, ["24", "32"]],
  ]) {
    writeFileSync(plan, JSON.stringify(retestPlan(data, keys)));
    const out = join(root, data.suite);
    run(out);
    const r = read(out);
    const offline = await offlineReport(data === production ? "memory" : "knowledge", r.version);
    assert.deepEqual({ ...offline, revision: r.revision, batch: r.batch }, r);
    assert.equal(r.mode, "mock");
    assert.equal(r.cases.filter((x) => x.status !== "pending").length, 2);
    if (data === production) {
      assert.deepEqual(summarize(memoryReport(r)), {
        executed: 2,
        passed: 1,
        precondition: 1,
        prohibited: 0,
        calls: 0,
        organizer: 0,
        tokens: 0,
      });
      assert.throws(() => run(out + ".local", "memory", out));
    } else {
      assert.equal(knowledgeStats(knowledgeReport(r)).read, 1);
      assert.equal(r.cases[31].cited, false);
    }
    assert.throws(() => run(out));
    assert.deepEqual(read(out), r);
  }
});

test("isolated request meter enforces cap and blocks retries after uncertain dispatch without calling a provider", (t) => {
  const root = mkdtempSync(join(tmpdir(), "eval-meter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const meter = new URL("../scripts/w7/request-meter.mjs", import.meta.url);
  const profile = new URL("../src/agent-runtime/pi-session.js", import.meta.url);
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {modelProfile} from "${profile}";
    import assert from "node:assert/strict";
    const url = modelProfile("glm").baseUrl+"/chat/completions";
    for(const outcome of ["cap","unknown","rate"]){
      process.env.W7_EXPERIMENT=outcome;
      process.env.EVAL_MAX_REQUESTS=outcome==="cap"?"1":"3";
      let sent=0;
      globalThis.fetch=async()=>{
        sent++;
        if(outcome==="unknown") throw new Error("transport failed");
        return new Response("{}",{status:outcome==="rate"?429:200});
      };
      await import("${meter}?"+outcome);
      if(outcome==="unknown") await assert.rejects(fetch(url),/transport failed/);
      else await fetch(url);
      await assert.rejects(fetch(url),outcome==="cap"?/limit reached/:/stopped/);
      assert.equal(sent,1);
    }
  `,
    ],
    { cwd: root, env: { PATH: process.env.PATH }, stdio: "pipe" },
  );
});

test("local score intake requires the exact selected arms and current fingerprints, leaving unrelated rows pending", (t) => {
  const root = mkdtempSync(join(tmpdir(), "eval-memory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = join(root, "plan.json"),
    source = join(root, "scored.json"),
    output = join(root, "out.json");
  const scores = {
    ...local,
    questions: "a".repeat(64),
    rubric: "b".repeat(64),
    batch: 3,
    cases: local.cases.filter((r) => r.id === "02"),
  };
  writeFileSync(
    plan,
    JSON.stringify(
      retestPlan({ ...local, questions: scores.questions, rubric: scores.rubric }, ["02-basic", "02-semantic"]),
    ),
  );
  const run = (data) => {
    writeFileSync(source, JSON.stringify(data));
    execFileSync(
      process.execPath,
      ["scripts/evaluation-retest.mjs", "memory", plan, source, local.version, "3", output],
      { stdio: "pipe" },
    );
  };
  assert.throws(() => run({ ...scores, questions: "f".repeat(64) }));
  assert.throws(() => run({ ...scores, cases: local.cases }));
  run({ ...scores, private: "not for export" });
  assert.equal(summarize(memoryReport(read(output))).executed, 2);
  assert(!("private" in read(output)));
});

test("Vue partial export preserves uncertain outcomes and omits raw text and traces", (t) => {
  const root = mkdtempSync(join(tmpdir(), "eval-vue-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = (name, data) => writeFileSync(join(root, name + ".json"), JSON.stringify(data));
  save("config", { commit: last.revision, dataset: "vue", questions: last.questions, model: last.model });
  save("B", { assist: false, pages: [] });
  save("plan", retestPlan(last, ["24", "32"]));
  save("B24", { i: 24, status: "unknown", ms: 4000, runId: "private" });
  const run = () =>
    execFileSync(
      process.execPath,
      ["scripts/evaluation-retest.mjs", "w7", join(root, "plan.json"), root, last.version, "3", join(root, "out.json")],
      { stdio: "pipe" },
    );
  assert.throws(run);
  save("B32", {
    i: 32,
    status: "completed",
    hints: [],
    answer: "private",
    usage: { totalTokens: 12, partial: true },
    refs: [],
  });
  run();
  const data = knowledgeReport(read(join(root, "out.json")));
  assert.equal(knowledgeStats(data).missing, 2);
  assert.equal(data.cases[23].reason, "unknown");
  assert.equal(data.cases[31].tokens, null);
  assert(!JSON.stringify(data).includes("private"));
});

test("fact review is independent of the original memory grade and strips all free text", () => {
  const before = structuredClone(production);
  const after = structuredClone(production);
  before.cases[3].facts = { source: "human", result: "pass" };
  after.cases[3].facts = { source: "human", result: "fail", answer: "private" };
  const report = memoryReport(after);
  assert.deepEqual(report.cases[3].facts, { source: "human", result: "fail" });
  assert.equal(report.cases[3].status, "passed");
  assert.equal(comparison(before, report).rows[3].factChange, "事实依据退步");
  after.cases[3].facts.source = "private";
  assert.throws(() => memoryReport(after));
});
