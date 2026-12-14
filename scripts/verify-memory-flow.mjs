// Disposable HTTP + Worker regression. Only the model endpoint is simulated.
// Use the restricted Worker role for actual dispatch, never insert memory rows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { checkMemories } from "../src/capabilities/memory-organizer.js";
import { rawDatabase } from "../src/database/client.js";

const env = process.env;
assert.equal(env.P5_MEMORY_FLOW, "1");
assert.equal(env.PGHOST, "127.0.0.1");
assert.equal(env.PGDATABASE, "p5_ci");
assert.equal(env.DATABASE_URL, undefined);
for (const url of [env.P5_TEST_URL, env.QWEN_BASE_URL]) assert.equal(new URL(url).hostname, "127.0.0.1");
const { a: { workspaceId } } = JSON.parse(await readFile(env.P5_TEST_FIXTURE));
const db = new pg.Client();
await db.connect();
env.PGUSER = "workbench_worker";
env.PGPASSWORD = env.WORKBENCH_WORKER_DB_PASSWORD;
const worker = spawn(process.execPath, ["src/orchestrator/run-worker.js"], { stdio: "inherit" });
let cookie = "";
async function api(path, data, method = data ? "POST" : "GET") {
  const res = await fetch(env.P5_TEST_URL + "/api/" + path, {
    method, headers: { cookie, origin: env.P5_TEST_URL, "Content-Type": "application/json" },
    body: JSON.stringify(data), signal: AbortSignal.timeout(15000),
  });
  assert.ok(res.ok, path + " " + res.status);
  if (!cookie) cookie = res.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  return res.json();
}
async function chat(prompt, answer, reject = false) {
  const id = randomUUID(), runId = randomUUID();
  await api("chat", { id, runId, model: "qwen", prompt });
  let decision;
  for (let i = 0; i < 240; ++i) {
    await delay(120);
    const { runs: [run] } = await api("workbench/chats/" + id);
    if (run.approval && !run.approvalDecision) {
      assert.ok(reject && !decision, "unexpected approval: " + run.approval.tool);
      assert.equal(run.approval.tool, "memory_edit");
      decision = run.approval.id;
      await api("workbench/runs/" + runId + "/approval", { id: decision, decision: "reject" });
    }
    if (["running", "queued"].includes(run.status)) continue;
    assert.equal(run.status, "completed", run.error);
    assert.equal(run.answer, answer);
    if (reject) {
      assert.ok(decision);
      assert.deepEqual(run.approvalRecords.map(r => r.outcome), ["rejected"]);
    }
    return run;
  }
  assert.fail("chat timed out");
}
const memory = "capabilities/memory";
const pending = async () => (await db.query("SELECT run_id FROM memory_pending WHERE workspace_id=$1", [workspaceId])).rows.map(r => r.run_id);
async function dispatch(run) {
  assert.ok((await pending()).includes(run.id), "completed input missing from queue");
  // Advance fixture timestamps only in this test database, never in the application.
  await db.query("UPDATE memory_pending SET due=now()-interval '1 minute' WHERE workspace_id=$1", [workspaceId]);
  await db.query("UPDATE p1_sessions SET updated_at=now()-interval '1 hour',last_finished=now()-interval '1 hour' WHERE last_finished IS NOT NULL");
  await db.query("UPDATE workbench_usage.ledger SET created_at=now()-interval '25 hours' WHERE workspace_id=$1 AND run_type='memory'", [workspaceId]);
  assert.equal(await checkMemories(AbortSignal.timeout(15000)), "sent");
  assert.ok(!(await pending()).includes(run.id));
  return api(memory);
}
try {
  await api("auth/sign-in/email", { email: "owner-a@example.test", password: env.P5_TEST_ACCOUNT_PASSWORD });
  const path = memory + "-settings";
  const settings = await api(path);
  await api(path, { ...settings, models: ["qwen"], automatic: true, semantic: true }, "PATCH");
  const initial = await api(memory);
  await chat("请记住我喜欢短句，再告诉我二加二等于几。", "未保存。四。", true);
  assert.deepEqual(await pending(), []);
  assert.deepEqual(await api(memory), initial);
  await chat("不要保存这条偏好，以后默认用中文回复。", "OK");
  assert.deepEqual(await pending(), []);
  console.log("Manual refusal continued, was audited and did not enqueue");

  const first = await chat("以后我的购房候选清单先列楼层，再列总价。", "OK");
  const created = (await dispatch(first)).find(m => m.title === "购房候选清单字段顺序");
  assert.ok(created && !created.locked);
  const second = await chat("补一条我的习惯，往后列买房备选时，先写在几楼，后写整套多少钱。", "OK");
  const notes = (await dispatch(second)).filter(m => m.title === "购房候选清单字段顺序");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].id, created.id);
  assert.equal(notes[0].content, created.content);
  const { rows: [item] } = await db.query("SELECT evidence FROM p3_memories WHERE id=$1 AND workspace_id=$2", [created.id, workspaceId]);
  assert.deepEqual(new Set(item.evidence), new Set([first.id, second.id]));
  const followup = await chat("列一份购房候选清单。春屋总价九十万，在七楼。秋屋总价六十万，在三楼。", "楼层、总价");
  assert.ok(followup.memoryRefs.some(m => m.id === created.id));
  console.log("Automatic ADD, REINFORCE, distinct source IDs and fresh-session injection passed");

  const report = await chat("以后我的门店来访简报默认只报有效来访数，别列总来访数。", "OK");
  const rule = (await dispatch(report)).find(m => m.content.includes("只报有效来访数"));
  assert.ok(rule);
  const reuse = await chat("整理门店来访简报。来访八组，有效三组。", "有效来访三组");
  assert.ok(reuse.memoryRefs.some(m => m.id === rule.id));
  const override = await chat("这次只报总来访，今天共七组，有效五组。", "总来访七组");
  assert.ok(!override.memoryRefs?.some(m => m.id === rule.id));
  assert.ok((await api(memory)).some(m => m.id === rule.id && m.revision === rule.revision));
  const ledger = await db.query("SELECT count(*)::int n FROM workbench_usage.ledger WHERE workspace_id=$1 AND run_type='memory' AND state='settled'", [workspaceId]);
  assert.equal(ledger.rows[0].n, 3);
  console.log("Report preference, one-time output restriction and three organizer calls verified");
} finally {
  if (worker.exitCode === null) {
    const done = once(worker, "exit");
    worker.kill();
    await done;
  }
  await rawDatabase().end();
  await db.end();
}
