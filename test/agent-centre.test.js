import { test } from "node:test";
import assert from "node:assert/strict";
import { agentIds, agentTasks, agentSuite, agentComparable, agentTools } from "../src/admin/agent-suite.js";
import { agentReport } from "../src/admin/agent-report.js";
import { simulationPlan } from "../src/admin/evaluation-jobs.js";
import { retestUrl } from "../src/admin/evaluation-quality.js";
import { retestPlan } from "../src/admin/evaluation.js";
import { prepareRequest } from "../scripts/evaluations/relay.mjs";
import { prepareAgent } from "../scripts/w8/centre.mjs";
import catalog from "../src/admin/evaluation-catalog.json" with { type: "json" };
const raw = {
  suite: agentSuite,
  revision: "1".repeat(40),
  mode: "live",
  sandbox: "local-docker-chat",
  model: "deepseek-flash",
  totals: { requests: 1, input: 123, output: 9 },
  passed: 1,
  cases: [
    {
      id: "W02",
      mode: "live",
      ms: 1000,
      turns: 1,
      taskDigest: agentTasks.W02.digest,
      downloads: [{ name: "summary-21.md", hash: "a".repeat(64) }],
      warnings: ["nonzeroCommand"],
      issues: [],
      tools: ["bash"],
      passed: true,
      requests: 1,
      input: 123,
      output: 9,
      answer: "sensitive",
    },
  ],
};
const plan = {
  key: "1".repeat(32),
  suite: "agent",
  mode: "simulation",
  budget: { requests: 5, input: 5000, output: 1000 },
};
test("W8 only selects canonical IDs and does not expand arms", () => {
  assert.deepEqual(simulationPlan(plan).items, agentIds);
  const single = simulationPlan({ ...plan, questions: ["W03", "W02"] });
  assert.deepEqual(single.items, ["W02", "W03"]);
  prepareAgent("", single);
  for (const questions of [["01"], ["W00"], ["W04"], ["W02", "W02"], [], ["W03-basic"]])
    assert.throws(() => simulationPlan({ ...plan, questions }));
  assert.throws(() => simulationPlan({ ...plan, mode: "live" }));
});
test("W8 history is sanitized, unselected cases stay pending and only real results prefill jobs", () => {
  const r = agentReport(raw, "v0.8.3");
  r.id = "base";
  assert.deepEqual(
    r.cases.map((c) => c.status),
    ["pending", "passed", "pending"],
  );
  assert.equal(r.cases[1].tokens, 132);
  assert(!JSON.stringify(r).includes("sensitive"));
  assert.equal(retestUrl(r, agentIds), "/admin/evaluations?suite=agent&base=base&retest=W02#live-job");
  assert.deepEqual(retestPlan(r, ["W02"]).items, ["W02"]);
  assert.equal(retestUrl({ ...r, mode: "mock" }, agentIds), null);
  assert(agentComparable(r, { ...r, version: "v0.8.4" }));
  for (const key of ["model", "mode", "sandbox", "questions", "rubric"])
    assert(!agentComparable(r, { ...r, [key]: "different" }));
});
test("W8 rejects unverified status, identity, downloaded file and metering mismatches", () => {
  for (const change of [
    { issues: ["content"] },
    { id: "W04" },
    { downloads: [] },
    { taskDigest: "x" },
    { input: 1 },
    { tools: ["kb_search"] },
    { warnings: ["text"] },
    { ms: -1 },
  ]) {
    assert.throws(() => agentReport({ ...raw, cases: [{ ...raw.cases[0], ...change }] }, "v0.8.4"));
  }
  assert.throws(() => agentReport(raw));
  assert.throws(() => agentReport({ ...raw, cases: [...raw.cases, ...raw.cases] }, "v0.8.3"));
});
test("DeepSeek file tools remain isolated from memory and knowledge plans", () => {
  const payload = () => ({
    model: raw.model,
    messages: [],
    tools: [...agentTools, "kb_read", "memory_read", "send"].map((name) => ({ function: { name } })),
  });
  const names = (suite) =>
    JSON.parse(prepareRequest(payload(), raw.model, suite).body).tools.map((t) => t.function.name);
  assert.deepEqual(names(agentSuite), agentTools);
  assert.deepEqual(names(catalog.memory.suite), ["memory_read"]);
});
