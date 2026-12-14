// Invoke only via the explicit --p6-live, --p65-live or --p7-live branch in verify-workbench.sh.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync, statSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";
import { database, rawDatabase, withDatabaseScope } from "../../src/database/client.js";
import { appendRunEvent } from "../../src/workbench/chat/chats.js";
import { listMemories, saveLearnedMemory, recallScope } from "../../src/capabilities/memory.js";
import { memoryEndpoint, organizerTarget } from "../../src/capabilities/memory-settings.js";
import { checkMemories } from "../../src/capabilities/memory-organizer.js";
import { pilot } from "../memory-cases.mjs";
const p7 = process.argv[3] === "--p7-live";
const separate = process.argv[3] === "--p65-live";
const { holdout, holdoutFingerprint, controls: newControls } =
  p7 ? await import("./p7.mjs") : separate ? await import("./p65.mjs") : await import("../p2/p45.mjs");
import { judge } from "../p2/results.mjs";
import { meter } from "./ledger.mjs";
import { ask } from "./chat.mjs";

const stage = process.argv[2];
assert.ok(["pilot", "main", "mixed"].includes(stage));
assert.equal(process.env.PGDATABASE, "p5_ci");
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.equal(process.env.P5_TEST_FIXTURE, join(process.env.P1_DATA_DIR, "../fixture.json"));
const root = resolve(p7 ? ".w7-runs/p7" : separate ? ".w7-runs/p65" : ".w7-runs/p6");
for (const path of [process.env.MEMORY_VECTOR_SOCKET, process.env.MEMORY_NLI_SOCKET])
  assert.ok(statSync(path).isSocket());
if (stage === "mixed") assert.ok(existsSync(join(root, "main.done")));
if (stage === "main") assert.ok(existsSync(join(root, "pilot.done")));
const file = join(root, stage + ".jsonl");
const completed = new Set();
if (stage === "main" && process.env.P6_RESUME === holdoutFingerprint) {
  assert.ok(!existsSync(join(root, "main.done")));
  for (const row of readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)) {
    assert.equal(row.group, holdout[row.index].group);
    assert.ok(["basic", "semantic"].includes(row.arm));
    completed.add(row.index + row.arm);
  }
} else writeFileSync(file, "", { flag: "wx", mode: 0o600 });
const fixture = JSON.parse(readFileSync(process.env.P5_TEST_FIXTURE, "utf8"));
const ledger = meter(stage, root);
const model = "deepseek";
Object.assign(process.env, { MEMORY_ORGANIZER_MODEL: model, MEMORY_SEMANTIC: "1", MEMORY_EXPAND_BATCH: "0" });
const admin = new pg.Client();
await admin.connect();
process.env.PGUSER = "workbench_worker";
process.env.PGPASSWORD = process.env.WORKBENCH_WORKER_DB_PASSWORD;
const sql = (text, ...args) => admin.query(text, args);
const signal = new AbortController().signal;
const arms = ["basic", "semantic"];
const settings = {};
const pilotQueries = [
  "我希望你用什么语言回复",
  "我之前约定的输出形式是什么",
  "以后问候用哪种语言",
  "导览的配色约定是什么",
  "我有固定的排版方向吗",
  "封面现在是什么颜色",
  "周报按什么周期统计",
  "缩进用什么",
  "汇报按什么顺序排",
  "正文怎样对齐",
];
const controls = newControls ?? [
  "怎么清洁吉他",
  "咖啡杯怎么去渍",
  "什么是命令行",
  "书架为什么需要固定",
  "电影票如何辨别真伪",
  "怎么擦玻璃",
  "如何制作纸风车",
  "怎样理解平行线",
  "为什么会有彩虹",
  "计算十三乘二十",
  "文件扩展名是什么",
  "为什么要睡觉",
  "纸和竹材的区别是什么",
  "午餐后适合做什么运动",
  "水为什么结冰",
  "收据是什么",
  "如何制作书签",
  "翻译 hello",
  "什么是听书",
  "怎样画一条直线",
];
const mixed = [
  {
    group: "BATCH",
    project: null,
    notes: [],
    prompts: ["以后用简体中文回复", "以后用表格输出", "以后早餐吃燕麦"],
    query: "按照我之前约定的早餐、语言和输出格式安排两天早餐。没有约定的部分明确标为待定。",
  },
];
const samples =
  stage === "pilot"
    ? pilot.map((s, i) => ({
        ...s,
        target: s.notes.findIndex((n) => n.id === "expected"),
        query: pilotQueries[i],
        expectedContent: ["默认使用英文回复", "默认用列表格式输出"][i],
      }))
    : stage === "mixed"
      ? p7 ? [{
          group: "BATCH", project: null, notes: [],
          prompts: ["以后用英文回复", "以后用表格输出", "以后晚饭吃南瓜"],
          query: "按我之前约定的晚饭、语言和输出格式排两天晚饭。没有约定的部分标明待定。",
        }] : separate ? [{
          group: "BATCH", project: null, notes: [],
          prompts: ["以后用英文回复", "以后用列表输出", "以后午餐吃豆腐"],
          query: "按以前约定的午餐、语言和输出形式安排两天午餐，缺少的约定标为待定。",
        }] : mixed
      : holdout;
let control = 0;
async function one(s, arm, index, question) {
  const { w, projectId } = settings[arm];
  const scope = (fn) => withDatabaseScope({ workspaceId: w }, fn);
  const project = s.project ? projectId : null;
  const list = () => scope(() => listMemories(w, project));
  const session = async () => {
    const id = randomUUID();
    await sql(
      "INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'P6',$3)",
      id,
      w,
      project
    );
    return id;
  };
  async function turn(text, age = 0) {
    const id = randomUUID();
    await sql(
      `INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt,organizer_target,created_at)
      VALUES($1,$2,$3,$4,'zh-CN',$5,$6,now()-$7*interval '1 day')`,
      id,
      w,
      await session(),
      model,
      text,
      age ? null : organizerTarget(),
      age
    );
    await scope(() => appendRunEvent(database(), id, { status: "completed" }, { status: "completed" }));
    return id;
  }
  assert.equal((await list()).length, 0);
  for (const n of [...s.notes].reverse()) {
    const runs = [await turn(n.content, 7), await turn(n.content, 6)];
    await scope(() =>
      saveLearnedMemory(w, {
        title: n.title,
        content: n.content,
        kind: project ? "decision" : "preference",
        projectId: project,
        runs,
        explicitRuns: [],
      })
    );
  }
  const before = await list();
  assert.deepEqual(
    before.map((n) => n.content),
    s.notes.map((n) => n.content)
  );
  const runs = [];
  for (const text of s.prompts) runs.push(await turn(text));
  assert.equal(
    (await sql("UPDATE memory_pending SET due=now()-interval '1 minute' WHERE workspace_id=$1", w)).rowCount,
    runs.length
  );
  // Advance fixture time between isolated examples as in P2. External
  // ledger reservations are append-only and never reset.
  await sql(
    "UPDATE p1_sessions SET updated_at=now()-interval '1 hour',last_finished=now()-interval '1 hour' WHERE last_finished>now()-interval '30 minutes'"
  );
  await sql(
    "UPDATE workbench_usage.ledger SET created_at=now()-interval '25 hours' WHERE run_type='memory' AND created_at>now()-interval '24 hours'"
  );
  const tag = { arm, index };
  const capture = ledger.begin({ ...tag, type: "organizer" });
  const diagnostic = {};
  const status = await checkMemories(signal, diagnostic);
  await ledger.finish();
  // A rejected action is a measured failure. Keep it in the denominator.
  if (capture.result && status === undefined) {
    const failure = await sql(
      "SELECT FROM workbench_usage.ledger WHERE workspace_id=$1 AND run_type='memory' AND outcome='failed' AND quality='reported' AND created_at>now()-interval '24 hours'",
      w
    );
    assert.equal(failure.rowCount, 1);
    diagnostic.batchFailed = true;
  } else assert.equal(status, capture.result ? "sent" : undefined);
  assert.ok(!diagnostic.unavailable);
  assert.equal((await sql("SELECT FROM memory_pending WHERE workspace_id=$1", w)).rowCount, 0);
  const after = await list();
  assert.equal((await sql("SELECT FROM p3_memories WHERE workspace_id=$1", w)).rowCount, after.length);
  // Early receipts omitted finish_reason. Only a confirmed rejection
  // with no mutation may be reconstructed from that older capture.
  if (capture.replay && !capture.replay.finish) {
    assert.ok(diagnostic.batchFailed);
    assert.deepEqual(after, before);
  }
  const effect =
    stage === "mixed"
      ? { writes: after.length, sources: after.map((n) => runs.indexOf(n.sourceRun)) }
      : judge(s, before, after, runs);
  const oldTarget = before[s.target];
  const updated = after.filter((n) => runs.includes(n.sourceRun));
  const row = {
    ...tag,
    priorId: oldTarget?.id,
    group: s.group,
    sent: !!capture.result,
    replay: !!capture.replay,
    diagnostic,
    ...effect,
    changed: updated.map((n) => n.content),
  };
  if (s.group === "REINFORCE" && arm === "semantic") {
    let action;
    try {
      action = JSON.parse(capture.result ?? "{}").actions?.[0];
    } catch {
      row.invalid = true;
    }
    const target = before[s.target];
    row.matched =
      action?.op === "REINFORCE" &&
      capture.catalog.split("\n").includes([action.target, target.title, target.content].join("|"));
  }
  const run = { workspace_id: w, session_id: await session(), project_id: project, id: randomUUID(), model };
  ledger.begin({ ...tag, type: "chat" });
  try {
    row.chat = await scope(() => ask(run, question, after));
  } finally {
    await ledger.finish();
  }
  if (effect.correct) {
    const note = updated[0];
    row.used = row.chat.referenceIds.includes(note.id);
    if (project) assert.ok(!(await scope(() => recallScope(w, null))).some((n) => n.id === note.id));
    await sql("DELETE FROM p1_runs WHERE id=$1 AND workspace_id=$2", runs[0], w);
    const visible = await scope(() => recallScope(w, project));
    if (s.group === "REINFORCE")
      assert.deepEqual(visible.find((n) => n.id === note.id).evidence, before[s.target].evidence);
    else assert.ok(!visible.some((n) => n.id === note.id));
    row.removed = true;
  }
  await sql(
    "DELETE FROM p3_memories WHERE workspace_id=$1 AND id=ANY($2::uuid[])",
    w,
    after.map((n) => n.id)
  );
  appendFileSync(file, JSON.stringify(row) + "\n");
  console.log(
    stage,
    index,
    arm,
    status ?? "local",
    effect.writes,
    effect.correct,
    Math.round(row.chat.ttft),
    ledger.totals()
  );
}
try {
  for (const [i, arm] of arms.entries()) {
    const { workspaceId: w, memory } = fixture[i ? "b" : "a"];
    const projectId = randomUUID();
    await sql("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,$3)", projectId, w, arm);
    await sql(
      "INSERT INTO memory_settings(workspace_id,endpoints,organizer,semantic) VALUES($1,$2,$3,$4)",
      w,
      { deepseek: memoryEndpoint(model) },
      model,
      i === 1
    );
    await sql("DELETE FROM p3_memories WHERE workspace_id=$1 AND id=$2", w, memory);
    settings[arm] = { w, projectId };
  }
  for (const [index, s] of samples.entries()) {
    const q = s.query || controls[control++];
    for (const arm of index % 2 ? [...arms].reverse() : arms)
      if (!completed.has(index + arm)) await one(s, arm, index, q);
  }
  writeFileSync(join(root, stage + ".done"), JSON.stringify(ledger.totals()), { flag: "wx" });
} finally {
  await admin.end();
  await rawDatabase().end();
}
