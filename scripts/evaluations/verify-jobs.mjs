import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { claimEvaluation, simulateNext, step } from "../../src/admin/evaluation-runner.js";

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
  console.log("Evaluation simulations verified permissions, cancellation, leases, budgets and uncertain receipts");
}
