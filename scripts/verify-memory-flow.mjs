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
const trialUrl = env.P5_TEST_URL + "/api/admin/operations/memory-trials";
let admin;
async function requestTrial(values = {}, status = 200) {
  const res = await fetch(trialUrl, { method: "POST",
    headers: { cookie: admin, origin: env.P5_TEST_URL, "Content-Type": "application/json" },
    body: JSON.stringify({ workspace: workspaceId, project: null, idle: 0, account: 0, scope: 0, ...values }) });
  assert.equal(res.status, status);
  return (await res.json()).ticket;
}
async function trial(values, expected) {
  const ticket = await requestTrial(values);
  assert.ok(ticket);
  for (let i = 0; i < 100; i++) {
    const { rows: [row] } = await db.query(`SELECT t.result,a.change_summary->>'outcome' AS outcome
      FROM workbench_scope.memory_trials t JOIN workbench_admin.audit a ON a.run_id=t.id
      WHERE t.id=$1 AND a.action='memoryTrial'`, [ticket]);
    if (!["queued", "running"].includes(row.result)) {
      assert.equal(row.result, expected);
      assert.equal(row.outcome, expected);
      return;
    }
    await delay(150);
  }
  assert.fail("Worker did not finish manual dispatch");
}
async function dispatch(run, first = false) {
  assert.ok((await pending()).includes(run.id), "completed input missing from queue");
  // Only the isolated fixture advances the platform's one-minute model spacing.
  // Session and candidate timestamps stay intact. Workspace/scope cooldowns use the product mechanism.
  if (!first) await db.query("UPDATE workbench_usage.ledger SET created_at=now()-interval '61 seconds' WHERE workspace_id=$1 AND run_type='memory'", [workspaceId]);
  if (first) {
    assert.equal(await checkMemories(AbortSignal.timeout(15000)), undefined);
    await requestTrial({}, 409);
    await db.query(`UPDATE "user" SET email='memory-eval-owner-a@example.test'
      WHERE id=(SELECT user_id FROM p1_workspaces WHERE id=$1)`, [workspaceId]);
    const page = await fetch(env.P5_TEST_URL + "/admin/evaluations", { headers: { cookie: admin } });
    assert.ok((await page.text()).includes("记忆整理评测"));
    const { items } = await (await fetch(trialUrl, { headers: { cookie: admin } })).json();
    assert.equal(items.length, 1);
    assert.equal(items[0].workspace, workspaceId);
    await requestTrial({ idle: -1 }, 400);
    await requestTrial({ project: randomUUID() }, 409);
    await db.query("BEGIN");
    for (const expected of [true, false]) {
      const { rows: [row] } = await db.query("SELECT workbench_scope.request_memory_trial($1,NULL,0,0,0) AS ticket", [workspaceId]);
      assert.equal(!!row.ticket, expected);
    }
    await db.query("ROLLBACK");
    await trial({ idle: 1800 }, "notReady");
    // Other fixture workspaces can still hold the global foreground guard.
    const { rowCount } = await db.query("UPDATE p1_sessions SET last_finished=now() WHERE workspace_id<>$1", [workspaceId]);
    assert.ok(rowCount);
    await trial({}, "busy");
    await db.query("UPDATE p1_sessions SET last_finished=now()-interval '3 minutes' WHERE workspace_id<>$1", [workspaceId]);
  } else {
    await trial({ account: 21600 }, "cooldown");
    await trial({ scope: 43200 }, "cooldown");
  }
  await trial({}, "sent");
  assert.ok(!(await pending()).includes(run.id));
  await requestTrial({}, 409);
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

  assert.equal((await fetch(trialUrl, { headers: { cookie } })).status, 401);
  const login = await fetch(env.P5_TEST_URL + "/api/admin/auth/sign-in/email", { method: "POST",
    headers: { origin: env.P5_TEST_URL, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "ops@example.test", password: env.P5_TEST_ACCOUNT_PASSWORD }) });
  admin = login.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  await requestTrial({}, 409);
  const first = await chat("以后我的购房候选清单先列楼层，再列总价。", "OK");
  const created = (await dispatch(first, true)).find(m => m.title === "购房候选清单字段顺序");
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
  await chat("新买家只说明想买二手房，列出已知需求。", "二手房");
  await chat("新买家只说明想买一居室，列出已知需求。", "一居室");
  console.log("Oversized search limit, empty result and invalid search recovery verified");
} finally {
  if (worker.exitCode === null) {
    const done = once(worker, "exit");
    worker.kill();
    await done;
  }
  await rawDatabase().end();
  await db.end();
}
