import { verifyJobs } from "./evaluations/verify-jobs.mjs";
// Disposable HTTP + Worker regression. Only the model endpoint is simulated.
// Use the restricted Worker role for actual dispatch, never insert memory rows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { withChrome } from "./chrome-session.mjs";
import { checkMemories } from "../src/capabilities/memory-organizer.js";
import { rawDatabase } from "../src/database/client.js";

const env = process.env;
assert.equal(env.P5_MEMORY_FLOW, "1");
assert.equal(env.PGHOST, "127.0.0.1");
assert.equal(env.PGDATABASE, "p5_ci");
assert.equal(env.DATABASE_URL, undefined);
for (const url of [env.P5_TEST_URL, env.QWEN_BASE_URL]) assert.equal(new URL(url).hostname, "127.0.0.1");
const { a: { workspaceId }, b: { workspaceId: other } } = JSON.parse(await readFile(env.P5_TEST_FIXTURE));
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
async function chat(prompt, answer, reject = false, existingChatId = null) {
  const id = existingChatId ?? randomUUID(), runId = randomUUID();
  await api("chat", { id, runId, model: "qwen", prompt });
  let decision;
  for (let i = 0; i < 240; ++i) {
    await delay(120);
    const { runs } = await api("workbench/chats/" + id);
    const run = runs.find((r) => r.id === runId);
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
    return { ...run, chatId: id };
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

async function platformStatus() {
  const response = await fetch(trialUrl + "/" + workspaceId, { headers: { cookie: admin } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const { standard, expanded } = await response.json();
  assert.equal(expanded, null);
  assert.deepEqual(Object.keys(standard).sort(), [
    "callLimit", "checkedAt", "reasons", "remainingCalls", "remainingTokens", "reservation", "retryAt", "tokenLimit",
  ]);
  assert.equal(standard.reservation, 6800);
  return standard;
}

async function verifyPlatform() {
  const url = trialUrl + "/" + workspaceId;
  assert.equal((await fetch(url, { headers: { cookie } })).status, 401);
  assert.equal((await fetch(trialUrl + "/" + other, { headers: { cookie: admin } })).status, 404);
  assert.equal((await fetch(trialUrl + "/bad", { headers: { cookie: admin } })).status, 400);
  const before = await pending();
  const fixture = randomUUID();
  const clear = () => db.query("DELETE FROM workbench_usage.ledger WHERE run_id=$1 AND workspace_id=$2", [fixture, other]);
  // Only the disposable second workspace gets synthetic usage. Oldest row first.
  async function seed(tokens, age, outcome = "completed", model = "qwen") {
    const { rows: [row] } = await db.query(`INSERT INTO workbench_usage.ledger
      (workspace_id,run_type,run_id,operation_id,cycle,metric,model,state,reserved_tokens,charged_tokens,outcome,created_at)
      VALUES ($1,'memory',$2,gen_random_uuid(),workbench_usage.cycle(now()),'model',$3,'settled',$4,$4,$5,
        now()-make_interval(secs=>$6)) RETURNING created_at`, [other, fixture, model, tokens, outcome, age]);
    return row.created_at.getTime();
  }
  async function blocked(reasons, until) {
    const status = await platformStatus();
    assert.deepEqual(status.reasons, reasons);
    assert.equal(Date.parse(status.retryAt), until);
    await trial({}, reasons[0]);
    return status;
  }
  const day = 86400000;
  // An in-progress chat has no predictable finish time. Keep this row invisible to the Worker.
  await db.query("BEGIN");
  try {
    await db.query(`INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt)
      SELECT gen_random_uuid(),workspace_id,id,'deepseek','zh-CN','fixture' FROM p1_sessions
      WHERE workspace_id=$1 LIMIT 1`, [other]);
    const { rows: [gates] } = await db.query(`SELECT
      workbench_scope.memory_platform('qwen',false,$1,now(),false) AS shared,
      workbench_scope.memory_platform('qwen',true,$1,now(),false) AS isolated`, [workspaceId]);
    assert.deepEqual(gates.shared.reasons, ["busy"]);
    assert.equal(gates.shared.retryAt, null);
    assert.deepEqual(gates.isolated.reasons, []);
  } finally {
    await db.query("ROLLBACK");
  }
  try {
    const last = await seed(100, 1);
    await blocked(["platformInterval"], last + 60000);
    await clear();

    const oldest = await seed(100, 6000);
    for (let i = 1; i < 30; i++) await seed(100, 6000 - i * 100);
    const full = await blocked(["platformCalls"], oldest + day);
    assert.equal(full.remainingCalls, 0);
    assert.equal(full.remainingTokens, 201000);
    if (env.P5_TEST_CHROME) {
      const count = async () => (await db.query("SELECT count(*) FROM workbench_scope.memory_trials")).rows[0].count;
      const requests = await count();
      await verifyTrialPanel();
      assert.equal(await count(), requests);
    }
    await db.query("UPDATE workbench_usage.ledger SET created_at=created_at-interval '24 hours' WHERE run_id=$1", [fixture]);
    const recovered = await platformStatus();
    assert.deepEqual(recovered.reasons, []);
    assert.equal(recovered.remainingCalls, 30);
    assert.equal(recovered.remainingTokens, 204000);
    assert.equal(recovered.retryAt, null);
    await clear();

    // The oldest two small rows expiring is insufficient. Wait for the third.
    await seed(1000, 5200);
    await seed(1000, 5100);
    const release = await seed(10000, 5000);
    for (let i = 1; i < 20; i++) await seed(10000, 5000 - i * 100);
    const short = await blocked(["platformTokens"], release + day);
    assert.equal(short.remainingTokens, 2000);
    await clear();

    // Exactly 6,800 remaining fits a standard call, but not a 10,000-token expanded batch.
    const drop = await seed(7200, 5000);
    for (let i = 1; i <= 19; i++) await seed(10000, 5000 - i * 100);
    assert.deepEqual((await platformStatus()).reasons, []);
    const { rows: [{ expanded }] } = await db.query(
      "SELECT workbench_scope.memory_platform('qwen',false,$1,now(),true) expanded", [workspaceId]);
    assert.equal(expanded.reservation, 10000);
    assert.deepEqual(expanded.reasons, ["platformTokens"]);
    assert.equal(Date.parse(expanded.retryAt), drop + day);
    await clear();

    const failure = await seed(50, 500, "failed");
    await seed(50, 300, "unknown");
    await seed(50, 200, "completed", "deepseek");
    await seed(50, 1, "failed");
    await blocked(["modelFailures", "platformInterval"], failure + day);
    await seed(50, 0, "completed");
    assert.deepEqual((await platformStatus()).reasons, ["platformInterval"]);
  } finally {
    await clear();
  }
  assert.deepEqual(await pending(), before);
  assert.equal((await db.query("SELECT count(*) FROM workbench_usage.ledger WHERE run_type='memory'")).rows[0].count, "0");
  console.log("Platform limits, rolling recovery, trial audit, model isolation and read-only diagnostics passed");
}

async function verifyTrialPanel() {
  await withChrome(env.P5_TEST_URL, async ({ call, wait, evaluate }) => {
    for (const pair of admin.split("; ")) {
      const split = pair.indexOf("=");
      await call("Network.setCookie", { url: env.P5_TEST_URL, name: pair.slice(0, split),
        value: pair.slice(split + 1), path: "/", httpOnly: true });
    }
    await call("Page.navigate", { url: env.P5_TEST_URL + "/admin/evaluations" });
    await wait(() => evaluate(`(() => {
      const select = document.querySelector("form.trial-controls select");
      if (!select) return false;
      select.selectedIndex = 1;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return document.querySelector(".trial-diagnostics")?.innerText.includes("平台整理次数已用完");
    })()`), "platform diagnosis");
    const select = async (selector,index) => {
      await evaluate(`(() => {
        const el = document.querySelector('${selector}');
        if (typeof ${JSON.stringify(index)} === "string") el.value = ${JSON.stringify(index)};
        else el.selectedIndex = ${JSON.stringify(index)};
        el.dispatchEvent(new Event("change",{bubbles:true}));
      })()`);
    };
    const result = text => wait(()=>evaluate(`document.querySelector(".memory-results")?.innerText.includes(${JSON.stringify(text)})`),text);
    const target = ".memory-comparison > div:first-child select";
    const base = ".memory-comparison > div:last-child select";
    assert.equal(await evaluate(`document.querySelector('${base}').value`),"");
    await result("前置失败");
    await select(target,1);
    await wait(()=>evaluate('document.querySelector(".memory-comparison").innerText.includes("12/12")'),"full memory");
    await select(base,2);
    await result("改善");
    await result("退步");
    await evaluate('document.querySelector(".memory-results thead input").click()');
    await wait(()=>evaluate('!!document.querySelector(".eval-actions textarea")'),"retest plan");
    const plan = JSON.parse(await evaluate('document.querySelector(".eval-actions textarea").value'));
    assert.deepEqual(plan.items,["01-basic","04-semantic"]);
    await select(target,2);
    await wait(()=>evaluate(`!document.querySelector(".eval-actions textarea") && document.querySelector('${base}').value === ""`),"reset on batch change");
    const panel = await evaluate('document.querySelector(".trial-diagnostics").innerText');
    assert.match(panel, /0 \/ 30/);
    assert.match(panel, /预计最早可重试/);
    await evaluate(`document.querySelector(".trial-diagnostics").dataset.stale = "yes";
      document.querySelector("form.trial-controls").closest("section").querySelector(".admin-secondary").click()`);
    await wait(() => evaluate('document.querySelector(".trial-diagnostics:not([data-stale])")?.innerText.includes("0 / 30")'),
      "read-only refresh");
    assert.ok(await evaluate('document.querySelector(".trial-diagnostics").getBoundingClientRect().right <= innerWidth'));
    await evaluate(`document.querySelector('.eval-tabs a[href*="suite=knowledge"]').click()`);
    await result("未读齐");
    await wait(()=>evaluate('document.querySelector(".memory-comparison").innerText.includes("8,473")'),"W7 summary");
    await select(base,1);
    await result("引用改善");
    await result("读取退步");
    await select(".eval-report .trial-controls select","regressed");
    await wait(()=>evaluate('document.querySelectorAll(".memory-results tbody tr").length === 1'),"only regression");
    await evaluate('document.querySelector(".memory-results thead input").click()');
    await wait(()=>evaluate('!!document.querySelector(".eval-actions textarea")'),"W7 retest plan");
    assert.deepEqual(JSON.parse(await evaluate('document.querySelector(".eval-actions textarea").value')).items,["32"]);
    for (const width of [390,1280]) {
      await call("Emulation.setDeviceMetricsOverride",{width,height:850,deviceScaleFactor:1,mobile:width===390});
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth && document.querySelector(".eval-report").scrollWidth <= document.querySelector(".eval-report").clientWidth'));
    }
  });
}

async function dispatch(run, first = false, checkCooldown = true) {
  assert.ok((await pending()).includes(run.id), "completed input missing from queue");
  // Only the isolated fixture advances the platform's one-minute model spacing.
  // Session and candidate timestamps stay intact. Workspace/scope cooldowns use the product mechanism.
  if (!first) await db.query("UPDATE workbench_usage.ledger SET created_at=now()-interval '61 seconds' WHERE workspace_id=$1 AND run_type='memory' AND created_at>now()-interval '61 seconds'", [workspaceId]);
  if (first) {
    assert.equal(await checkMemories(AbortSignal.timeout(15000)), undefined);
    await requestTrial({}, 409);
    await db.query(`UPDATE "user" SET email='memory-eval-owner-a@example.test'
      WHERE id=(SELECT user_id FROM p1_workspaces WHERE id=$1)`, [workspaceId]);
    const page = await fetch(env.P5_TEST_URL + "/admin/evaluations", { headers: { cookie: admin } });
    const html = await page.text();
    assert.ok(html.includes("记忆整理评测") && html.includes("记忆评测对照"));
    const reportsUrl = env.P5_TEST_URL + "/api/admin/operations/evaluations";
    assert.equal((await fetch(reportsUrl, { headers: { cookie } })).status, 401);
    const reports = await (await fetch(reportsUrl, { headers: { cookie: admin } })).json();
    assert.deepEqual(reports.items.map(r => [r.mode,r.cases.length]), [["local",40],["local",40],["production",24],["local",24],["local",24],["mock",40],["mock",24]]);
    const [kb,memoryMock] = reports.items.slice(-2);
    assert.deepEqual(kb.cases.filter(c=>c.status!=="pending").map(c=>[c.id,c.read,c.cited]),
      [["24",true,true],["32",false,false]]);
    assert.deepEqual(memoryMock.cases.filter(c=>c.status!=="pending").map(c=>[c.id,c.arm,c.status]),
      [["02","basic","precondition"],["02","semantic","passed"]]);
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
    const busy = await platformStatus();
    assert.deepEqual(busy.reasons, ["busy"]);
    assert.ok(Date.parse(busy.retryAt) > Date.parse(busy.checkedAt));
    await trial({}, "busy");
    await db.query("UPDATE p1_sessions SET last_finished=now()-interval '3 minutes' WHERE workspace_id<>$1", [workspaceId]);
    await verifyPlatform();
    await verifyArchive(reportsUrl, reports.items);
    await verifyJobs({origin: env.P5_TEST_URL, admin, cookie, worker: rawDatabase(), owner: db,
      baseline: reports.items.find(r=>r.cases.length===24).id});
  } else if (checkCooldown) {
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
  const review = async run => (await api("workbench/chats/" + run.chatId)).runs[0].memoryReview;
  const first = await chat("以后我的购房候选清单先列楼层，再列总价。", "OK");
  assert.equal(first.memoryReview, "pending");
  const web = new pg.Client({ user: "workbench_web", password: env.WORKBENCH_WEB_DB_PASSWORD });
  await web.connect();
  try {
    for (const id of [workspaceId, other]) {
      await web.query("SELECT set_config('workbench.workspace', $1, false)", [id]);
      const result = await web.query("SELECT run_id FROM memory_pending WHERE run_id=$1", [first.id]);
      assert.equal(result.rowCount, id === workspaceId ? 1 : 0);
    }
    await assert.rejects(web.query("SELECT consent FROM memory_pending"), { code: "42501" });
  } finally {
    await web.end();
  }
  const organizeFirst = async () => {
    if (!env.P5_TEST_CHROME) return dispatch(first, true);
    let entries;
    await withChrome(env.P5_TEST_URL, async ({ signIn, wait, evaluate, call }) => {
      await signIn("a");
      await wait(() => evaluate('!!document.querySelector(".composer-context")'), "signed in");
      await call("Page.navigate", { url: env.P5_TEST_URL + "/?chat=" + first.chatId });
      const button = 'document.querySelector(".assistant-content .chat-notice button")';
      await wait(() => evaluate('!!' + button), "pending memory status");
      entries = await dispatch(first, true);
      await evaluate(button + ".click()");
      await wait(() => evaluate('/已用于记忆整理并保存|contributed to a saved memory/.test(document.body.innerText)'), "saved memory status");
    });
    return entries;
  };
  const created = (await organizeFirst()).find(m => m.title === "购房候选清单字段顺序");
  assert.ok(created && !created.locked);
  assert.equal(await review(first), "saved");
  const second = await chat("补一条我的习惯，往后列买房备选时，先写在几楼，后写整套多少钱。", "OK");
  const notes = (await dispatch(second)).filter(m => m.title === "购房候选清单字段顺序");
  assert.equal(await review(second), "saved");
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
  const {rows:traces} = await db.query(`
    SELECT context_trace t FROM workbench_usage.ledger
    WHERE workspace_id=$1 AND run_type='chat' AND metric='model' AND state='settled'`,[workspaceId]);
  assert(traces.some(({t}) => t?.followup && Number.isInteger(t.budgetTruncated)));
  assert(traces.some(({t})=>t?.memoryTokens>0 && t.memoryResultTokens===0));
  assert(traces.some(({t})=>t?.memoryResultTokens>0 && t.memoryResultTokens<=t.resultTokens && t.kbResultTokens===0));
  assert.equal(override.memoryReview, null);
  for (const [title,content] of [
    ["甲店营业规则","甲店工作日 08:00 至 19:15 营业，禁止携带宠物。"],
    ["乙店营业规则","乙店每日 10:30 至 21:30 营业，允许宠物，需电话预约。"],
    ["的房源推广文案","以后我的房源推广文案固定用第一人称,最后写一句邀约"],
  ]) await api(memory, {title,content,kind:title.includes("文案")?"preference":"fact",locked:true});
  const copy = await chat("给一套有花园的住宅写一段推广文案。", "我向您介绍这套带花园的住宅。欢迎联系我看房。");
  assert.equal(copy.memoryRefs.length, 1);
  const store = await chat("甲店平时哪几天开门、几点营业到几点、能带宠物吗？只给一句话。", "工作日 08:00 至 19:15，禁止携带宠物。");
  assert.equal(store.memoryRefs.length, 1);
  const unknown = await chat("丙店几点营业到几点、能带宠物吗？没有明确资料请直接说不知道。", "不知道");
  assert.deepEqual(unknown.memoryRefs, []);
  await api(memory + "/" + created.id, { revision: notes[0].revision }, "DELETE");
  assert.equal(await review(first), "unconfirmed");
  assert.equal(await review(second), "unconfirmed");
  console.log("Review receipt, first-person preference and store isolation passed");
  console.log("Memory injection and tool result attribution verified");
  console.log("Oversized search limit, empty result and invalid search recovery verified");

  // v0.14.0 walkthrough: policy editor, multi-turn option+confirmation, same-session update,
  // daily vs retrospective recall, conflict quarantine/resolution, revision rollback, and source deletion.
  // Advance the first 3 settled organizer ledger rows past the 24-hour rolling workspace limit.
  await db.query("UPDATE workbench_usage.ledger SET created_at=now()-interval '25 hours' WHERE workspace_id=$1 AND run_type='memory'", [workspaceId]);
  const policy0 = await api(memory + "-policy");
  const policy1 = await api(memory + "-policy", { policyPrompt: "保留已敲定的报表周期与原因", version: policy0.workspaceVersion }, "PATCH");
  assert.equal(policy1.effective, "保留已敲定的报表周期与原因");
  const policyReset = await api(memory + "-policy", { reset: true, version: policy1.workspaceVersion }, "PATCH");
  assert.equal(policyReset.workspacePrompt, "");

  const latestSettings = await api(path);
  await api(path, { ...latestSettings, models: ["qwen"], automatic: true, semantic: true, multiTurnConsent: true }, "PATCH");

  const wt1 = await chat("给我两个报表汇总周期方案。", "可选方案：1. 按月汇总；2. 按周汇总。");
  const wt2 = await chat("以后按第二个，月底核对太晚了。", "OK", false, wt1.chatId);
  const wtNotes1 = await dispatch(wt2, false, false);
  const cadence1 = wtNotes1.find((m) => m.title === "报表汇总周期");
  assert.ok(cadence1 && cadence1.content.includes("按周汇总"), "expected multi-turn decision saved");
  assert.ok(cadence1.optionRuns?.includes(wt1.id), "expected optionRuns link to assistant turn");
  const eps1 = await api(memory + "-episodes");
  assert.ok(eps1.some((e) => e.summary.includes("月底核对太晚")), "expected episode created");

  const wt3 = await chat("以后报表汇总周期改成按日汇总。", "OK", false, wt1.chatId);
  const wtNotes2 = await dispatch(wt3, false, false);
  const cadence2 = wtNotes2.find((m) => m.id === cadence1.id);
  assert.ok(cadence2 && cadence2.revision === 2 && cadence2.content.includes("按日汇总"));
  const { rows: [cadenceRow] } = await db.query(
    "SELECT evidence, option_runs FROM p3_memories WHERE id=$1 AND workspace_id=$2",
    [cadence2.id, workspaceId],
  );
  assert.deepEqual(cadenceRow.evidence, [wt3.id]);

  const dailyAnswer = await chat("今天怎么出报表？", "按日汇总");
  assert.ok(dailyAnswer.memoryRefs.some((r) => r.id === cadence2.id && r.type === "semantic"));
  assert.ok(!dailyAnswer.memoryRefs.some((r) => r.type === "episode"));

  const retroAnswer = await chat("最初为什么没选月报？", "因为月底核对太晚");
  assert.ok(retroAnswer.memoryRefs.some((r) => r.type === "episode"));

  const ambigRun = await chat("报表汇总周期要不改成按季度汇总。", "OK");
  await dispatch(ambigRun, false, false);
  const ambigChat = (await api("workbench/chats/" + ambigRun.chatId)).runs.find((r) => r.id === ambigRun.id);
  assert.equal(ambigChat.memoryReview, "conflict");
  const openConflicts = await api(memory + "-conflicts");
  assert.equal(openConflicts.length, 1);
  await api(`${memory}-conflicts/${openConflicts[0].id}/resolve`, { decision: "keep_old" }, "POST");
  assert.equal((await api(memory + "-conflicts")).length, 0);

  const revs = await api(`${memory}/${cadence2.id}/revisions`);
  assert.deepEqual(revs.map((r) => r.revision), [2, 1]);
  const rolled = await api(`${memory}/${cadence2.id}`, {
    action: "rollback", targetRevision: 1, revision: cadence2.revision,
  }, "PATCH");
  assert.equal(rolled.revision, 3);
  assert.equal(rolled.locked, true);
  assert.ok(rolled.content.includes("按周汇总"));

  await db.query("DELETE FROM p1_sessions WHERE id=$1 AND workspace_id=$2", [wt1.chatId, workspaceId]);
  const afterDeleteEps = await api(memory + "-episodes");
  assert.ok(!afterDeleteEps.some((e) => e.sessionId === wt1.chatId), "expected episode removed with source chat");
  const afterDeleteRevs = await api(`${memory}/${cadence2.id}/revisions`);
  assert.ok(!afterDeleteRevs.some((r) => r.revision === 1 || r.revision === 2), "expected dependent revisions removed");
  assert.equal((await api(memory)).find((m) => m.id === cadence2.id)?.expired, true);
  const postDeleteChat = await chat("现在还有报表汇总周期约定吗？", "没有相关约定");
  assert.ok(!postDeleteChat.memoryRefs?.some((r) => r.id === cadence2.id));
  console.log("v0.14.0 walkthrough (policy, multi-turn, update, episode recall, conflict, rollback, deletion) passed");
} finally {
  if (worker.exitCode === null) {
    const done = once(worker, "exit");
    worker.kill();
    await done;
  }
  await rawDatabase().end();
  await db.end();
}

async function verifyArchive(url, original) {
  const get = async (query) => {
    const res = await fetch(url + "?" + query, { headers: { cookie: admin } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const post = (data, auth = admin, origin = env.P5_TEST_URL) => fetch(url, {
    method: "POST", headers: { cookie: auth, origin, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const task = { suite: "knowledge", key: randomUUID().replaceAll("-", "") };
  assert.equal((await post(task, cookie)).status, 401);
  assert.equal((await post(task, admin, "https://example.invalid")).status, 403);
  assert.equal((await post({ ...task, mode: "production" })).status, 400);
  assert.equal((await post({ ...task, suite: "fixed" })).status, 400);
  assert.equal((await fetch(url+"?pageSize=31",{headers:{cookie:admin}})).status,400);
  const ids = await Promise.all([1,2].map(async () => {
    const response = await post(task);
    assert.equal(response.status, 200);
    return (await response.json()).id;
  }));
  assert.ok(ids[0] && ids[0] === ids[1]);
  assert.equal((await post({...task,suite:"memory"})).status,409);
  for (let i=0;i<30;i++) {
    const res=await post({suite:"memory",key:randomUUID().replaceAll("-","")});
    assert.equal(res.status,200);
  }
  const last=await get("suite=memory&page=99&pageSize=30");
  assert.equal(last.page,2);
  assert.equal(last.total,34);
  assert.deepEqual(last.items.map(r=>r.id),original.filter(r=>r.cases.length===24).map(r=>r.id));
  const pinned=await get("suite=memory&pageSize=5&q=MOCK&base="+last.items[0].id);
  assert.equal(pinned.baseline.id,last.items[0].id);
  assert.equal(pinned.items.length,5);
  assert.equal(pinned.total,31);
  assert.equal((await get("suite=knowledge&base="+last.items[0].id)).baseline,null);
  assert.equal((await get("suite=knowledge&version=v0.7.9&q=glm")).total,2);
  assert.equal((await get("q=%25")).total,0);
}
