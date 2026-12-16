import { once } from "node:events";

import { createAuth } from "../../src/workbench/auth.js";
import { database } from "../../src/database/client.js";
import { importModelCredential } from "../../src/agent-runtime/model-credentials.js";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
const env = process.env,
  out = env.OUT,
  base = env.P5_TEST_URL;
assert.equal(new URL(base).hostname, "127.0.0.1");
assert.equal(env.PGHOST, "127.0.0.1");
assert.equal(env.PGDATABASE, "p5_ci");
const list = process.argv.slice(2);
assert.ok(list.length && list.every((n) => /^(0[1-9]|1[012])$/.test(n)));
const arms = list.flatMap((n) => ["semantic", "basic"].map((a) => n + "-" + a));
const db = database();
const save = (name, obj) => writeFileSync(join(out, name + ".json"), JSON.stringify(obj, null, 2), { mode: 0o600 });
const get = async (q, ...args) => (await db.query(q, args)).rows;
const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);
const auth = createAuth({ provisioning: true });
const relay = env.EVAL_RELAY;
const active = (arm, turn) => writeFileSync(join(out, arm + ".turn"), turn);
const workers = [],
  accounts = [];
const guard = () => {
  if (existsSync(out + "/STOP")) throw Error("stopped");
};
async function setup(arm) {
  const email = "memory-eval-" + arm + "@example.test",
    password = env.P5_TEST_ACCOUNT_PASSWORD;
  const info = await auth.api.signUpEmail({ body: { email, password, name: arm } });
  const [{ id: w }] = await get("INSERT INTO p1_workspaces(user_id) values($1) returning id", info.user.id);
  const login = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  const cookie = login.headers
    .getSetCookie()
    .map((x) => x.split(";")[0])
    .join("; ");
  assert.ok(cookie);
  async function api(path, data, method = data ? "POST" : "GET") {
    const res = await fetch(base + "/api/" + path, {
      method,
      headers: { cookie, origin: base, "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw Error(arm + " " + path + " " + res.status + " " + (await res.text()).slice(0, 120));
    return res.json();
  }
  const policy = {
    models: ["deepseek"],
    defaultModel: "deepseek",
    capabilities: { web: false, skills: false, feishu: false, context7: false },
    tools: { bash: 2, write: 2, edit: 2, write_workspace_file: 2, save_workspace_file: 2, memory_edit: 1 },
  };
  await get("INSERT INTO workbench_config.revisions(workspace_id,document) VALUES ($1,$2)", w, policy);
  await importModelCredential(db, w, "deepseek", "sandbox-" + arm);
  const path = "capabilities/memory-settings",
    settings = await api(path);
  assert.equal(settings.version, null);
  assert.equal(settings.destinations.deepseek.id, "deepseek-flash");
  assert.equal(settings.destinations.deepseek.origin, "https://api.deepseek.com");
  const semantic = arm.endsWith("semantic");
  await api(path, { ...settings, models: ["deepseek"], automatic: true, semantic, enabled: true }, "PATCH");
  const conf = await api(path);
  assert.equal(conf.semantic, semantic);
  assert.ok(conf.automatic);
  assert.equal(conf.organizer, "deepseek");
  const n = arm.slice(0, 2),
    file = "qf-memory-" + n + ".json";
  const content = readFileSync(join(out, file), "utf8");
  const sample = JSON.parse(content);

  const projects = {};
  if (n === "04") for (const name of ["青瓷", "白石"]) projects[name] = (await api("projects", { name, files: [] })).id;
  assert.deepEqual(await api("capabilities/memory"), []);
  const result = { w, arm, semantic, projects, sessions: [], trials: [] };
  save(arm, result);
  return { arm, w, api, sample, result, projects };
}
async function snapshot(a) {
  const state = {};
  for (const [name, id] of Object.entries({ personal: null, ...a.projects })) {
    state[name] = await a.api("capabilities/memory" + (id ? "?projectId=" + id : ""));
  }
  return state;
}
async function chat(a, s) {
  const { arm, api, result, w } = a;
  const data = {
    id: s.id,
    chat: randomUUID(),
    projectId: a.projects[s.scope] ?? null,
    before: await snapshot(a),
    turns: [],
  };
  result.sessions.push(data);
  for (const t of s.turns) {
    guard();
    const runId = randomUUID();
    active(arm, t.id);
    const turn = { id: t.id, runId, prompt: t.content };
    data.turns.push(turn);
    save(arm, result);
    await api("chat", {
      id: data.chat,
      projectId: data.projectId,
      runId,
      model: "deepseek",
      prompt: t.content,
      approvalMode: "ask",
      thinkingLevel: "low",
      temporary: false,
    });
    for (let j = 0; j < 800; j++) {
      await delay(220);
      guard();
      const [state] = await get("select status,approval from p1_runs where id=$1 and workspace_id=$2", runId, w);
      assert.ok(!state.approval, "unexpected tool approval");
      if (["running", "queued"].includes(state.status)) continue;
      const c = await api("workbench/chats/" + data.chat);
      assert.equal(c.workspaceId, w);
      const r = c.runs.find((v) => v.id === runId);
      assert.equal(r.prompt, t.content);
      assert.equal(r.model, "deepseek");
      Object.assign(turn, {
        answer: r.answer,
        status: r.status,
        error: r.error,
        refs: r.memoryRefs ?? [],
        usage: r.usage,
      });
      save(arm, result);
      log(arm, t.id, r.status, turn.refs.length, r.error ?? "");
      break;
    }
    assert.ok(["completed", "failed"].includes(turn.status), arm + " " + t.id + " unexpected status");
    assert.ok(turn.status === "completed" && turn.answer, "Incomplete turn");
  }
  const [{ session_file }] = await get(
    "select session_file from p1_sessions where id=$1 and workspace_id=$2",
    data.chat,
    w,
  );
  if (session_file) copyFileSync(join(env.P1_DATA_DIR, session_file), join(out, arm + "-" + s.id + ".jsonl"));
}
async function dispatch(a) {
  const { arm, result, w } = a,
    s = result.sessions.at(-1);
  const pending = () =>
    get(
      "SELECT run_id,candidate,awaiting,project_id FROM memory_pending WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2",
      w,
      s.projectId,
    );
  const rows = await pending();
  if (rows.length) {
    guard();
    active(arm, "dispatch-" + s.id);
    for (let k = 0; k < 4; k++) {
      await get(
        "UPDATE workbench_usage.ledger SET created_at=now()-interval '61 seconds' WHERE run_type='memory' AND created_at>now()-interval '60 seconds'",
      );
      const [{ ticket }] = await get("select workbench_scope.request_memory_trial($1,$2,0,0,0) ticket", w, s.projectId);
      assert.ok(ticket);
      let status;
      for (let j = 0; j < 360; j++) {
        await delay(180);
        guard();
        const [r] = await get("select result from workbench_scope.memory_trials where id=$1", [ticket][0]);
        status = r.result;
        if (!["queued", "running"].includes(status)) break;
      }
      result.trials.push({ ticket, stage: s.id, status });
      log(arm, "dispatch", s.id, status);
      if (["checked", "sent"].includes(status)) break;
      if (["busy", "global"].includes(status) && k < 3) {
        await delay(300);
        continue;
      }
      throw Error(arm + " dispatch " + status);
    }
  }
  s.after = await snapshot(a);
  s.pending = await pending();
  save(arm, result);
}
const pool = async (arr, fn, n = 4) => {
  const todo = arr.slice();
  let err;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (!err && todo.length) {
        const x = todo.shift();
        try {
          await fn(x);
        } catch (e) {
          err = e;
        }
      }
    }),
  );
  if (err) throw err;
};
async function audit() {
  const usage = await get(
    "SELECT workspace_id,run_id,run_type,tool,metric,state,outcome,charged_tokens,quality,context_trace FROM workbench_usage.ledger",
  );
  const memories = await get(
    "SELECT workspace_id,id,project_id,source_run,revision,evidence,explicit_evidence,hash,stage FROM p3_memories",
  );
  const trials = await get("SELECT workspace,project,result,id FROM workbench_scope.memory_trials");
  const pending = await get("SELECT workspace_id,project_id,run_id,candidate,awaiting FROM memory_pending");
  const runs = await get("select workspace_id,id,status,memory_context->'refs' as refs from p1_runs");
  save("audit", { usage, memories, trials, pending, runs });
  log("AUDIT", JSON.stringify({ runs: runs.length, memories: memories.length, usage: usage.length }));
}
try {
  assert.equal((await get("select id from p1_workspaces")).length, 0);
  await pool(arms, async (arm) => accounts.push(await setup(arm)), 3);
  accounts.sort((a, b) => arms.indexOf(a.arm) - arms.indexOf(b.arm));
  log("prepared", accounts.length);
  const count = Math.min(5, arms.length);
  for (let i = 0; i <= count; i++) {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "./scripts/evaluations/preload.mjs",
        i === count ? "scripts/evaluations/dispatch.mjs" : "src/orchestrator/run-worker.js",
      ],
      { env: { ...env, PGUSER: "workbench_worker", PGPASSWORD: env.WORKBENCH_WORKER_DB_PASSWORD }, stdio: "inherit" },
    );
    workers.push(child);
  }
  await delay(1800);
  for (const phase of ["S", "A", "B", "C"]) {
    const batch = accounts.filter((a) => a.sample.sessions.some((s) => s.id === phase));
    if (!batch.length) continue;
    const perform = (a) =>
      chat(
        a,
        a.sample.sessions.find((s) => s.id === phase),
      );
    if (phase === "S") await perform(batch.shift());
    await pool(batch, perform, count);
    if (phase === "S") batch.unshift(accounts.find((a) => a.sample.sessions[0].id === "S"));
    // Advance only the background idle clock in the disposable database.
    await get(
      "UPDATE p1_sessions SET last_finished=now()-interval '3 minutes' WHERE last_finished>now()-interval '2 minutes'",
    );
    for (const a of batch) {
      await dispatch(a);
      if (phase === "C") assert.ok((await fetch(relay + "/finish/" + a.arm, { method: "POST" })).ok);
    }
    await audit();
  }
  await audit();
  save("complete", { arms, live: true });
} finally {
  await audit().catch(() => {});
  await Promise.all(
    workers.map(async (c) => {
      if (c.exitCode === null && c.signalCode === null) {
        const done = once(c, "exit");
        c.kill();
        await done;
      }
    }),
  );
  await db.end();
}
