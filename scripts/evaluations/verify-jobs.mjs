import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { claimEvaluation, simulateNext, step } from "../../src/admin/evaluation-runner.js";

import catalog from "../../src/admin/evaluation-catalog.json" with { type: "json" };
import { agentTasks } from "../../src/admin/agent-suite.js";
import { agentReport } from "../../src/admin/agent-report.js";
import { knowledgeReport } from "../../src/admin/knowledge-report.js";

export async function verifyJobs({ origin, admin, cookie, worker, owner, baseline }) {
  const url = origin + "/api/admin/operations/evaluation-jobs";
  const call = async (path = "", data, status = 200, auth = admin, source = origin) => {
    const response = await fetch(url + path, {
      method: data ? "POST" : "GET",
      headers: { cookie: auth, origin: source, "Content-Type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert.equal(response.status, status, path);
    return response.json();
  };
  const plan = (limits = {}) => ({
    key: randomUUID().replaceAll("-", ""),
    mode: "simulation",
    suite: "memory",
    questions: ["02"],
    budget: { requests: 2, input: 180, output: 30, ...limits },
    baseline,
  });
  const create = (data) => call("", data);
  const stop = (id) => call("/" + id + "/stop", {});
  const get = (id) => call("/" + id);
  const claim = () => claimEvaluation(worker);
  await call("", undefined, 401, cookie);
  await call("", plan(), 401, cookie);
  await call("", plan(), 403, admin, "https://example.invalid");
  await call("", { ...plan(), mode: "live" }, 400);
  await call("", { ...plan(), baseline: randomUUID() }, 409);
  await call("/" + randomUUID(), undefined, 404);
  const input = plan();
  const [a, b] = await Promise.all([create(input), create(input)]);
  assert.equal(a.id, b.id);
  await call("", { ...input, questions: ["03"] }, 409);
  assert.equal((await stop(a.id)).status, "stopped");
  assert.equal(await claim(), null);
  const job = await create(plan());
  const tasks = (await Promise.all([claim(), claim()])).filter(Boolean);
  assert.equal(tasks.length, 1);
  const t = tasks[0];
  assert.equal(t.id, job.id);
  assert.equal((await get(job.id)).lease, undefined);
  const run = (action, ...args) => step(worker, t, action, "02-basic", ...args);
  assert.equal(await step(worker, { ...t, lease: randomUUID() }, "heartbeat"), "denied");
  assert.equal(await run("reserve", "one", 100, 20), "reserved");
  assert.equal(await run("reserve", "one", 100, 20), "duplicate");
  assert.equal(await run("finish"), "invalid");
  assert.equal((await stop(job.id)).status, "stopping");
  assert.equal(await run("reserve", "two", 10, 1), "stopping");
  assert.equal(await run("settle", "one", 70, 7), "settled");
  assert.equal(await run("settle", "one", 70, 7), "settled");
  assert.equal(await run("settle", "one", 71, 7), "conflict");
  const stopped = await get(job.id);
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(stopped.usage, { requests: 1, input: 70, output: 7, pending: 0, heldInput: 0, heldOutput: 0 });
  const normal = await create(plan());
  assert.deepEqual(await simulateNext(worker), { id: normal.id, state: "completed" });
  assert.deepEqual((await get(normal.id)).finished, ["02-basic", "02-semantic"]);
  for (const cap of [{ requests: 1 }, { input: 179 }, { output: 29 }]) {
    const limited = await create(plan(cap));
    assert.equal((await simulateNext(worker)).state, "blocked");
    const result = await get(limited.id);
    assert.equal(result.reason, "budget");
    assert.equal(result.usage.requests, 1);
  }
  const concurrent = await create(plan());
  const next = await claim();
  const reserve = (slot) => step(worker, next, "reserve", "02-basic", slot, 100, 20);
  assert.deepEqual((await Promise.all([reserve("a"), reserve("b")])).sort(), ["blocked", "reserved"]);
  assert.equal((await get(concurrent.id)).usage.heldInput, 100);
  await step(worker, next, "unknown");
  assert.equal((await get(concurrent.id)).status, "unknown");
  const over = await create(plan());
  const underestimated = await claim();
  assert.equal(await step(worker, underestimated, "reserve", "02-basic", "chat", 50, 10), "reserved");
  assert.equal(await step(worker, underestimated, "settle", "02-basic", "chat", 51, 9), "blocked");
  assert.equal((await get(over.id)).reason, "estimate");
  assert.equal((await get(over.id)).usage.input, 51);
  const lost = await create({ ...plan(), suite: "knowledge", questions: ["24", "32"], baseline: null });
  const orphan = await claim();
  assert.equal(await step(worker, orphan, "reserve", "24", "lookup", 30, 5), "reserved");
  await owner.query("UPDATE workbench_ops.evaluation_jobs SET heartbeat=now()-interval '3 minutes' WHERE id=$1", [
    lost.id,
  ]);
  assert.equal(await claim(), null);
  assert.equal(await step(worker, orphan, "reserve", "24", "retry", 20, 2), "unknown");
  assert.equal((await get(lost.id)).usage.pending, 1);
  assert.equal(await step(worker, orphan, "settle", "24", "lookup", 25, 2), "settled");
  assert.equal((await get(lost.id)).status, "unknown");
  assert.equal((await get(lost.id)).usage.heldOutput, 0);
  assert.ok((await call()).some((j) => j.id === lost.id));
  // Exercise the live lease and archive transaction without running a model.
  const live = await create({
    ...plan(),
    mode: "live",
    confirmed: true,
    suite: "knowledge",
    questions: ["24"],
    baseline: null,
  });
  assert.equal(await claim(), null);
  const {
    rows: [{ task }],
  } = await worker.query("SELECT workbench_scope.claim_evaluation('live') task");
  assert.equal(task.id, live.id);
  assert.equal(await step(worker, task, "reserve", "24", "lookup", 100, 20), "reserved");
  assert.equal(await step(worker, task, "settle", "24", "lookup", 80, 10), "settled");
  assert.equal(await step(worker, task, "finish", "24"), "review");
  const report = knowledgeReport({
    ...catalog.knowledge,
    mode: "local",
    version: task.plan.version,
    revision: "1234567",
    batch: 1,
    cases: Array.from({ length: 40 }, (_, i) => ({
      id: String(i + 1).padStart(2, "0"),
      ...(i === 23 ? { status: "completed", tokens: 90, ms: 100, read: true, cited: true } : { status: "pending" }),
    })),
  });
  const publish = async (payload) =>
    (await worker.query("SELECT workbench_scope.publish_evaluation($1,$2,$3) id", [task.id, task.lease, payload]))
      .rows[0].id;
  assert.equal(await publish({ ...report, model: "wrong" }), null);
  const invalid = structuredClone(report);
  invalid.cases[23].tokens++;
  await assert.rejects(publish(invalid), /receipt mismatch/);
  const archived = await publish(report);
  assert.ok(archived);
  assert.equal(await publish(report), archived);
  assert.equal((await get(task.id)).reportId, archived);
  assert.equal((await get(task.id)).status, "completed");
  {
    const w8 = { ...plan(), mode: "live", confirmed: true, suite: "agent", questions: ["W03"], baseline: null };
    await call("", { ...w8, baseline: archived }, 409);
    await call("", { ...w8, questions: ["W04"] }, 400);
    const job = await create(w8);
    const {
      rows: [{ task: lease }],
    } = await worker.query("SELECT workbench_scope.claim_evaluation('live') task");
    assert.equal(lease.id, job.id);
    assert.equal(await step(worker, lease, "reserve", "W01", "a", 100, 15), "invalid");
    assert.equal(await step(worker, lease, "reserve", "W03", "a", 100, 15), "reserved");
    assert.equal(await step(worker, lease, "settle", "W03", "a", 80, 10), "settled");
    assert.equal(await step(worker, lease, "finish", "W03"), "review");
    const data = agentReport({
      ...catalog.agent,
      revision: "0".repeat(40),
      mode: "live",
      version: lease.plan.version,
      totals: { requests: 1, input: 80, output: 10 },
      passed: 0,
      cases: [
        {
          id: "W03",
          taskDigest: agentTasks.W03.digest,
          mode: "live",
          passed: false,
          issues: ["delivery"],
          warnings: [],
          turns: 2,
          downloads: [],
          requests: 1,
          input: 80,
          output: 10,
          ms: 300,
        },
      ],
    });
    const store = async (payload) =>
      (await worker.query("SELECT workbench_scope.publish_evaluation($1,$2,$3) id", [lease.id, lease.lease, payload]))
        .rows[0].id;
    const mismatch = structuredClone(data);
    mismatch.cases[2].input++;
    mismatch.cases[2].output--;
    await assert.rejects(store(mismatch), /receipt mismatch/);
    const receipt = await store(data);
    assert.ok(receipt);
    assert.equal(await store(data), receipt);
    const page = await fetch(origin + "/api/admin/operations/evaluations?suite=agent&base=" + receipt, {
      headers: { cookie: admin },
    });
    const history = await page.json();
    assert.equal(history.baseline.id, receipt);
    assert.deepEqual(
      history.items[0].cases.map((c) => c.status),
      ["pending", "pending", "failed"],
    );
  }
  console.log("Evaluation simulations verified permissions, cancellation, leases, budgets and uncertain receipts");
}
