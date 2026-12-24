import pg from "pg";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { replaceSource, settingsFor, testApi, until } from "./local-http.mjs";

let ordinary, traceCookie, contextFixture = false;
const api = await testApi(cookie => { ordinary = cookie; });
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.port, process.env.W7_DB_PORT);
const owner = new pg.Pool({ connectionString: url.href });
const { id: workspace } = await api("workspace");
const calls = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks));
  const { messages, tools = [], model } = payload;
  if (payload.stream === false) {
    const content = JSON.stringify({
      title: "冷链",
      aliases: ["冷运别名"],
      facts: [{ source: "S1", summary: "导航", quote: "冷链" }],
    });
    return res.end(
      JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }], usage: { total_tokens: 55 } })
    );
  }
  const userAt = messages.findLastIndex((m) => m.role === "user");
  const prompt = JSON.stringify(messages[userAt]);
  const toolData = messages
    .slice(userAt + 1)
    .filter((m) => m.role === "tool")
    .map((m) => m.content);
  const text = JSON.stringify(messages);
  const names = tools.map((t) => t.function.name);
  calls.push({ prompt, names, text });
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta, finish_reason = null) =>
    res.write(
      "data: " +
        JSON.stringify({
          id: "kb",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n"
    );
  send({ role: "assistant" });
  const id = /queryId[^0-9a-f]{1,15}([0-9a-f-]{36})/iu.exec(text)?.[1];
  const invoke = (name, args) => {
    send({
      tool_calls: [
        {
          index: 0,
          id: "call" + toolData.length,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    send({}, "tool_calls");
  };
  if (contextFixture) {
    const checkpoint = text.includes("## Goal");
    send({ content: checkpoint ? "## Goal\n编写门店周报\n## Progress\n内部摘要标记" : "sample ".repeat(1850) });
    send({}, "stop");
    return res.end("data: [DONE]\n\n");
  }
  if (prompt.includes("慢请求")) await delay(2200);
  if (prompt.includes("下载测试") && !toolData.length)
    invoke("publish_artifact", { name: "W7-check.md", content: "# W7 local download" });
  else if (prompt.includes("下载测试") || prompt.includes("关闭") || prompt.includes("临时")) {
    send({ content: "已关闭" });
    send({}, "stop");
  } else if (!id && !toolData.length) invoke("kb_search", { query: "冷链" });
  else if (id && prompt.includes("编号校验")) {
    if (!toolData.length) invoke("kb_search", { queryId: id, documents: ["D999"] });
    else if (toolData.length === 1 && toolData[0].includes("knowledgeSourceUnavailable"))
      invoke("kb_search", { queryId: id, documents: ["D1"] });
    else {
      send({ content: toolData.length === 2 && toolData[1].includes("寄存期限七天") ? "已核实[K1]" : "编号异常" });
      send({}, "stop");
    }
  }
  else if (id && prompt.includes("补读校验")) {
    const blocks = toolData.map(data => JSON.parse(data).evidence ?? []);
    if (!blocks.length) invoke("kb_search", { queryId: id, documents: ["D1"], keywords: ["寄存期限"] });
    else if (blocks.length === 1) invoke("kb_read", { query: "附件退回", ordinal: 0 });
    else {
      const general = blocks[0].find(item => item.text.includes("寄存期限七天"));
      const extra = blocks[1].find(item => item.text.includes("封签完整"));
      send({ content: general && extra && !blocks[0].some(item => item.path.endsWith("lookup.md"))
        ? "七天，封签完整【" + general.id + "、" + extra.id + "】" : "缺少依据" });
      send({}, "stop");
    }
  }
  else if (id && toolData.length < 2 && !toolData.join().includes("K1"))
    invoke("kb_search", { queryId: id, keywords: ["温控特例", "免收"] });
  else if (prompt.includes("无依据断言")) {
    send({ content: "冷链免收服务费 [K1]。官方没有规定次数上限，可以使用任意多次 [K1]。" });
    send({}, "stop");
  }
  else if (prompt.includes("寄存规则")) {
    // A model fixture can only cite codes actually supplied by the runtime.
    const evidence = toolData.flatMap(data => JSON.parse(data).evidence ?? []);
    const general = evidence.find(item => item.text.includes("寄存期限七天"));
    const special = evidence.find(item => item.text.includes("冷藏品限一天"));
    send({ content: general ? "普通寄存七天 [" + general.id + "]。" +
      (special ? "冷藏品限一天 [" + special.id + "]。" : "冷藏品例外依据不足。") : "依据不足" });
    send({}, "stop");
  }
  else if (prompt.includes("展开") && toolData.length < 2) invoke("kb_read", { codes: ["K1"] });
  else if (prompt.includes("联验产物") && toolData.length === 2)
    invoke("publish_artifact", { name: "evidence.md", content: "温控特例免收服务费。" });
  else if (prompt.includes("审批") && toolData.length < 3)
    invoke("write_workspace_file", { name: "w7-approval.md", content: "测试" });
  else {
    send({ content: prompt.includes("伪造") ? "伪造 [K999]" : "冷链免收服务费 [K1]" });
    send({}, "stop");
  }
  res.end("data: [DONE]\n\n");
});
server.listen(39542, "127.0.0.1");
await once(server, "listening");
const { id } = await api("knowledge/create", { name: "W7 测试" });
const path = "knowledge/" + id + "/";
const settings = { name: "W7 测试", models: ["qwen"], enabled: true, bindings: [] };
const only = { mode: "only", ids: [id] };
const session = randomUUID();
async function submit(prompt, knowledge, chat = randomUUID(), other = {}) {
  const runId = randomUUID();
  await api("chat", { id: chat, runId, prompt, model: "qwen", locale: "zh-CN", knowledge, ...other });
  const get = async () => (await api("workbench/chats/" + chat)).runs.find((r) => r.id === runId);
  return {
    runId,
    get,
    done: () =>
      until(async () => {
        const r = await get();
        return !["queued", "running"].includes(r.status) && r;
      }),
  };
}
async function ask(...args) {
  const r = await (await submit(...args)).done();
  assert.equal(r.status, "completed", r.error);
  return r;
}
try {
  await api("chat", { id: session, runId: randomUUID(), prompt: "冷链", model: "qwen", knowledge: only }, 404);
  const grant = await settingsFor(api, id, settings);
  await api(path + "settings", settings, 409);
  await api(path + "settings", { ...grant, endpoints: {} }, 409);
  await api(path + "settings", { ...grant, endpoints: { qwen: "changed" } }, 409);
  await api(path + "settings", grant);
  await api(path + "upload?path=service.md", Buffer.from("# 冷链\n温控特例免收服务费。\n## 例外\n损坏另计。"));
  await until(async () =>
    (await api("knowledge/list")).some((item) => item.id === id && item.ready === 1 && !item.pending && !item.running)
  );
  await api(path + "inspect", { phrase: "温控特例" });
  const checked = await until(async () => {
    const s = await api(path + "inspection", {});
    return s && !s.pending && s;
  });
  assert.equal(checked.counts.hit, 1);
  const r = await ask("冷链如何处理？展开", only, session);
  assert.equal(r.knowledgeRefs?.[0]?.cited, true, JSON.stringify(calls.map((c) => [c.names, c.text.slice(-220)])));
  assert.equal(r.knowledgeRefs.length, 2);
  assert.equal(JSON.parse(calls[1].text).filter((m) => m.role === "tool").length, 1);
  assert.match(calls[2].text, /损坏另计/);
  assert.deepEqual(calls[0].names.sort(), ["kb_list", "kb_read", "kb_search"]);
  await verifyTrace(r.id);
  const ref = { runId: r.id, id: "K1" };
  assert.match((await api(path + "citation", ref)).blocks[0].body, /温控特例/);
  await api(path + "citation", { ...ref, id: "K2x" }, 404);
  const wiki = await api(path + "wiki");
  await api(path + "wiki", {
    op: "enable",
    model: "qwen",
    zone: "Asia/Shanghai",
    assist: true,
    endpoint: wiki.models.find((m) => m.id === "qwen").endpoint,
  });
  await until(async () => (await api(path + "wiki")).pages.length === 1);
  const aided = await ask("冷链有哪些例外？", only);
  assert.match(calls.at(-2).text, /冷运别名/);
  assert.equal(aided.knowledgeRefs[0].cited, true);
  await api(path + "wiki", { op: "pause" });
  const fake = await ask("伪造冷链", only);
  assert.doesNotMatch(calls.at(-1).text, /冷运别名/);
  assert.match(fake.answer, /资料不足/);
  assert.ok(fake.knowledgeRefs.every((item) => !item.cited));
  const unsupported = await ask("冷链无依据断言", only);
  assert.match(unsupported.answer, /所查片段.*资料不足/);
  assert.ok(unsupported.knowledgeRefs.length && unsupported.knowledgeRefs.every(r => !r.cited));
  const automatic = await ask("请查冷链", { mode: "auto" });
  assert.equal(automatic.knowledgeRefs?.[0]?.cited, true);
  await ask("临时会话", undefined, undefined, { temporary: true });
  assert.ok(!calls.at(-1).names.includes("kb_search"));
  await owner.query("INSERT INTO workbench_resource.policies(workspace_id,limits) VALUES($1,$2)", [
    workspace,
    { chatSeconds: 1 },
  ]);
  try {
    const timed = await (await submit("冷链 慢请求超时", only)).done();
    assert.equal(timed.error, "timeout");
    assert.equal(timed.status, "failed");
  } finally {
    await owner.query("DELETE FROM workbench_resource.policies WHERE workspace_id=$1", [workspace]);
  }
  const slow = await submit("冷链 慢请求", only);
  await until(() => calls.at(-1).prompt.includes("慢请求") && !calls.at(-1).prompt.includes("超时"));
  await api("workbench/runs/" + slow.runId + "/cancel", {});
  assert.equal((await slow.done()).status, "cancelled");
  const attachment = await ask("下载测试", { mode: "off" });
  assert.match(await api("workbench/artifacts/" + attachment.artifacts[0].id + "/download"), /W7 local download/);
  const task = randomUUID();
  const request = {
    id: task,
    title: "知识库自动问答",
    topic: "冷链",
    model: "qwen",
    kind: "once",
    fireAt: new Date(Date.now() + 3500).toISOString(),
  };
  await api("automations/tasks", request);
  await api("automations/tasks/" + task + "/execution", { keepInputs: true, knowledge: only });
  const history = async () => (await api("automations")).runs.filter((r) => r.task_id === task);
  const first = await until(
    async () => (await history()).find((r) => r.source === "once" && ["failed", "completed"].includes(r.status)),
    65000
  );
  assert.equal(first.status, "completed", first.error);
  const result = (await api("workbench/chats/" + first.execution_session)).runs[0];
  assert.ok(result.knowledgeRefs.some((r) => r.cited));
  const { rows: meter } = await owner.query(
    "SELECT DISTINCT run_type FROM workbench_usage.ledger WHERE run_id=ANY($1)",
    [[first.id, first.execution_id]]
  );
  assert.deepEqual(meter, [{ run_type: "automation" }]);
  const rename = { ...settings, name: "只改库名" };
  await api(path + "settings", await settingsFor(api, id, rename));
  await api(path + "settings", await settingsFor(api, id, rename));
  assert.match((await api(path + "citation", ref)).blocks[0].body, /温控特例/);
  const rerun = randomUUID();
  await api("automations/tasks/" + task + "/run", { id: rerun });
  const renamed = await until(async () =>
    (await history()).find((r) => r.id === rerun && ["failed", "completed"].includes(r.status))
  );
  assert.equal(renamed.status, "completed", renamed.error);
  const waiting = await submit("请查冷链并审批", { mode: "auto" });
  const approval = await until(async () => (await waiting.get()).approval);
  const [old] = (await api(path + "documents")).items;
  await api(path + "upload?path=service.md&replace", Buffer.from("未确认"), 409);
  await replaceSource(api, path, "service.md", Buffer.from("新条款"));
  await api(path + "delete-file", { path: "service.md", sourceToken: old.sourceToken }, 409);
  await api(path + "delete-file", { path: "service.md" }, 409);
  await api(path + "upload?path=service.md&replace=" + old.sourceToken, Buffer.from("旧页面"), 409);
  await api(path + "citation", ref, 404);
  await api("workbench/runs/" + waiting.runId + "/approval", { id: approval.id, decision: "approve" });
  assert.equal((await waiting.done()).error, "knowledgeSourceUnavailable");
  await replaceSource(api, path, "service.md", Buffer.from("# 冷链\n温控特例免收服务费。"));
  await until(async () =>
    (await api("knowledge/list")).some((item) => item.id === id && item.ready === 1 && !item.pending && !item.running)
  );
  const stale = await settingsFor(api, id, rename);
  const blocker = await owner.connect();
  let racer, delivery;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1,421809))", [workspace]);
    racer = await submit("请查冷链联验产物", { mode: "auto" });
    // Revoke while the exact answer and file await the workspace storage lock.
    delivery = await until(async () => (await owner.query(
      `SELECT artifact_delivery FROM p1_runs WHERE id=$1 AND EXISTS (
        SELECT FROM pg_stat_activity WHERE usename='workbench_worker' AND wait_event='advisory'
        AND $2=ANY(pg_blocking_pids(pid)))`, [racer.runId, blocker.processID]
    )).rows[0]?.artifact_delivery);
    assert.equal(delivery.files.length, 1);
    assert.ok(delivery.knowledge.refs.some((r) => r.cited));
    await api(path + "settings", { ...stale, models: [], endpoints: {} });
    await api(path + "settings", { ...stale, name: "过期表单" }, 409);
    assert.deepEqual(await api("knowledge/scope", { model: "qwen" }), []);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  const revoked = await racer.done();
  assert.equal(revoked.error, "knowledgeSourceUnavailable");
  assert.ok(!revoked.answer && !revoked.knowledgeRefs?.length && !revoked.artifacts.length);
  await api("workbench/artifacts/" + delivery.files[0].id + "/download", undefined, 404);
  // Recreate an interrupted delivery, as seen by a replacement worker.
  const recovered = randomUUID();
  await owner.query(
    `INSERT INTO p1_runs(id,session_id,workspace_id,model,locale,prompt,kb_state,kb_scope,status,artifact_delivery)
     SELECT $1,session_id,workspace_id,model,locale,prompt,kb_state,kb_scope,'running',$2
     FROM p1_runs WHERE id=$3`,
    [recovered, { ...delivery, sessionFile: undefined }, racer.runId]
  );
  const replay = await until(async () => (await owner.query(
    `SELECT status,error,kb_refs,artifact_delivery FROM p1_runs WHERE id=$1 AND status<>'running'`, [recovered]
  )).rows[0]);
  assert.deepEqual(replay, { status: "failed", error: "knowledgeSourceUnavailable", kb_refs: null, artifact_delivery: null });
  assert.equal((await owner.query("SELECT FROM artifacts WHERE run_id=ANY($1)", [[recovered, racer.runId]])).rowCount, 0);
  const manual = randomUUID();
  await api("automations/tasks/" + task + "/run", { id: manual });
  const denied = await until(async () =>
    (await history()).find((r) => r.id === manual && ["failed", "completed"].includes(r.status))
  );
  assert.equal(denied.error, "knowledgeSourceUnavailable");
  await ask("关闭后继续", { mode: "off" }, session);
  assert.ok(!calls.at(-1).text.includes("温控特例"));
  assert.ok(!calls.at(-1).names.includes("kb_search"));
  const library = (await api("knowledge/create", { name: "寄存规则验证" })).id;
  const root = "knowledge/" + library + "/";
  const scope = { mode: "only", ids: [library] };
  const query = "寄存规则规定的期限是多少？冷藏品有什么例外？";
  const options = { ...settings, name: "寄存规则验证" };
  await api(root + "settings", await settingsFor(api, library, options));
  async function upload(file, text, total) {
    await api(root + "upload?path=" + file, Buffer.from(text));
    await until(async () => (await api("knowledge/list")).some(c =>
      c.id === library && c.ready === total && !c.pending && !c.running));
  }
  try {
    await upload("general.md", "# 寄存规则\n寄存期限七天。", 1);
    const checkedIds = await ask("寄存期限编号校验", scope);
    assert.match(checkedIds.answer, /已核实/);
    const partial = await ask(query, scope);
    assert.match(partial.answer, /例外依据不足/);
    assert.equal(partial.knowledgeRefs.filter(r => r.cited).length, 1);
    await upload("exceptions.md", "# 特殊品类\n例外条款。冷藏品限一天。", 2);
    const both = await ask(query, scope);
    const cited = both.knowledgeRefs.filter(r => r.cited);
    assert.equal(cited.length, 2);
    assert.match(both.answer, /普通寄存七天.*冷藏品限一天/);
    for (const source of cited) {
      const page = await api(root + "citation", { runId: both.id, id: source.id });
      assert.match(page.blocks[0].body, source.path.endsWith("exceptions.md") ? /冷藏品限一天/ : /寄存期限七天/);
    }
    await upload("lookup.md", "# 售后\n## 首项\n原件。\n## 次项\n清单。\n## 附件退回\n封签完整。", 3);
    const focused = await ask("普通寄存期限，补读校验", scope);
    assert.match(focused.answer, /七天，封签完整\[K\d+\]\[K\d+\]/);
    const linked = focused.knowledgeRefs.filter(r => r.cited);
    assert.equal(linked.length, 2);
    const extra = linked.find(r => r.path.endsWith("lookup.md"));
    const page = await api(root + "citation", { runId: focused.id, id: extra.id });
    assert.ok(page.blocks.some(b => b.body.includes("封签完整")));
    await api(root + "settings", await settingsFor(api, library, { ...options, enabled: false }));
    await api(root + "citation", { runId: focused.id, id: extra.id }, 404);
    for (const source of cited) await api(root + "citation", { runId: both.id, id: source.id }, 404);
    console.log("Cross-document rule, exception, missing evidence and revoked citations passed");
  } finally {
    await api(root + "remove", {});
  }
  await verifyCompaction();
  console.log(
    "W7.5 automation, revocation, billing, inventory, download, Pi tool, expansion, forged ID, automatic, temporary, timeout, cancel, approval, stale citation, replay passed",
    calls.length
  );
} finally {
  server.close();
  await owner.end();
  await api(path + "remove", {});
}

async function verifyTrace(runId) {
  const origin = process.env.BETTER_AUTH_URL;
  const login = await fetch(origin + "/api/admin/auth/sign-in/email", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email: "trace@example.test", password: process.env.W7_TEST_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie().map(s => s.split(";")[0]).join("; ");
  traceCookie = cookie;
  const storage = await api("workbench/storage");
  assert.ok(storage.indexed > 0 && storage.runs > 0 && storage.traces > 0);
  assert.equal(storage.quota, storage.bytes + storage.indexed);
  assert.equal(storage.total, storage.quota + storage.records + storage.pi);
  assert.ok(Object.values(storage).every(n => n === null || Number.isSafeInteger(n)));
  await api("workbench/storage?workspace=" + randomUUID(), undefined, 400);
  assert.equal((await fetch(origin + "/api/workbench/storage")).status, 401);
  const resource = await fetch(origin + "/api/admin/resources?workspace=" + workspace, { headers: { cookie } });
  assert.equal(resource.status, 200);
  assert.deepEqual((await resource.json()).storage, storage);
  const ranking = origin + "/admin/resources?storage=1";
  assert.equal((await fetch(ranking, { redirect:"manual", headers:{cookie:ordinary} })).status, 307);
  const report = await (await fetch(ranking, { headers:{cookie} })).text();
  assert.match(report, /工作区占用排行/);
  assert.ok(report.includes("owner-a@example.test") && report.includes("知识库索引"));
  assert.doesNotMatch(report, /冷链如何处理|service\.md/);
  const inventory = "SELECT * FROM workbench_admin.storage_inventory($1,$2)";
  for (const args of [[null,null], [null,workspace], ["invalid",null]]) {
    await assert.rejects(owner.query(inventory,args), { code:"42501" });
  }
  console.log("Storage totals, personal scope, admin ranking and unauthenticated denial verified");
  const link = origin + "/admin/runs?workspace=" + workspace + "&kind=chat&run=" + runId;
  const page = await fetch(link, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("上下文诊断") && html.includes("系统提示") && html.includes("工具结果"));
  assert.match(html, /对比请求/);
  assert.doesNotMatch(html, /温控特例|损坏另计|冷链如何处理|service\.md/);
  const response = await fetch(link, { redirect: "manual" });
  assert.equal(response.status, 307);
  assert.equal((await fetch(link, { redirect: "manual", headers: { cookie: ordinary } })).status, 307);
  const permissions = await owner.query(`SELECT
    has_function_privilege('workbench_web','workbench_scope.record_context(uuid,jsonb)','EXECUTE') AS write,
    has_function_privilege('workbench_worker','workbench_admin.run_context(text,uuid,text,uuid)','EXECUTE') AS read`);
  assert.deepEqual(permissions.rows[0], { write: false, read: false });
  for (const data of [{followup:"secret"},{budgetTruncated:"secret"},{resultTokens:1,kbResultTokens:1,memoryResultTokens:1},{repeatRead:1},{ phase: "secret" }, { compressionAt: "secret" }, { compactTitle:"secret" }, { prompt: "secret" }, { notes: [["deadbeef","secret"]] }, { failure: "secret" }]) {
    await assert.rejects(owner.query("SELECT workbench_scope.record_context($1,$2)", [randomUUID(),data]), {code:"22023"});
  }
  const sql = "SELECT item FROM workbench_admin.run_context($1,$2,'chat',$3) item";
  const token = (await owner.query("SELECT token FROM admin_session ORDER BY \"expiresAt\" DESC LIMIT 1")).rows[0].token;
  await assert.rejects(owner.query(sql, ["invalid", workspace, runId]));
  assert.equal((await owner.query(sql, [token, randomUUID(), runId])).rowCount, 0);
  const start = performance.now();
  const { rows } = await owner.query(sql, [token, workspace, runId]);
  const ms = performance.now() - start;
  const blocks = rows[0].item.sources.blocks;
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].id, "K1");
  assert.equal(blocks[0].cited, true);
  assert.match(html, /已引用/);
  assert.doesNotMatch(JSON.stringify(rows), /温控特例|损坏另计|冷链如何处理|service\.md/);
  const models = rows.map(row => row.item).filter(row => row.metric === "model");
  assert.equal(models.length, 3);
  for (const [i, item] of models.entries()) {
    assert.equal(item.trace.messages, JSON.parse(calls[i].text).length);
    assert.equal(item.trace.tools, calls[i].names.length);
    assert.equal(item.trace.stage, "sent");
    assert.equal(item.trace.outline, JSON.parse(calls[i].text).map(m =>
      ({system:"S",developer:"S",user:"U",assistant:"A",tool:"T"})[m.role] ?? "X").join(""));
    assert.equal(item.trace.memory, "strict");
    assert.ok(item.trace.elapsed >= 0 && item.trace.systemTokens > 0);
  }
  assert.equal(models[2].trace.evidence, 2);
  assert.equal(models[2].trace.expansions, 1);
  assert.ok(models[2].trace.resultTokens > 0);
  assert.equal(models[2].trace.kbResultTokens, models[2].trace.resultTokens);
  assert.equal(models[2].trace.memoryResultTokens,0);
  assert.match(html,/工具结果中/);
  assert.ok(rows.some(({item}) => item.tool === "kb_read" && item.trace.elapsed >= 0));
  const connection = await owner.connect();
  try {
    // Replay a write under a savepoint. Never replace a real observation.
    await connection.query("BEGIN");
    await connection.query("SELECT set_config('workbench.workspace',$1,true)", [workspace]);
    const { rows: [ticket] } = await connection.query(`
      UPDATE workbench_usage.ledger SET context_trace=NULL WHERE run_id=$1 AND metric='model' RETURNING id`, [runId]);
    const sample = { ...models[0].trace, notes: [["01234567","included"]] };
    const write = "SELECT workbench_scope.record_context($1,$2)";
    const times = [];
    for (let i = 0; i < 50; i++) {
      await connection.query("SAVEPOINT snapshot");
      const t = performance.now();
      await connection.query(write, [ticket.id, sample]);
      times.push(performance.now()-t);
      if (i === 0) {
        await connection.query(write, [ticket.id, { compression:"threshold",compressionState:"completed",discardedMessages:3 }]);
        await connection.query(write, [ticket.id, { compression:"manual",compressionState:"failed",discardedMessages:9 }]);
        await connection.query(write, [ticket.id, { compressionIncomplete:true }]);
        const { rows: [stored] } = await connection.query("SELECT context_trace FROM workbench_usage.ledger WHERE id=$1",[ticket.id]);
        assert.equal(stored.context_trace.discardedMessages,3);
        assert.equal(stored.context_trace.compressionIncomplete,true);
        assert.deepEqual(stored.context_trace.notes,sample.notes);
      }
      await connection.query("ROLLBACK TO snapshot");
      await connection.query("RELEASE snapshot");
    }
    times.sort((a,b) => a-b);
    console.log("Context diagnostics checked", { calls: models.length, rows: rows.length, readMs:ms, writeP95:times[47] });
  } finally {
    await connection.query("ROLLBACK");
    connection.release();
  }
}

// The local Qwen fixture produces enough text to trigger Pi's real cut point.
// The split-turn path may generate more than one model call per checkpoint.
async function verifyCompaction() {
  contextFixture = true;
  const chat = randomUUID(), start = calls.length, runs = [];
  const query = "SELECT item FROM workbench_admin.run_context($1,$2,'chat',$3) item";
  const token = (await owner.query('SELECT token FROM admin_session ORDER BY "expiresAt" DESC LIMIT 1')).rows[0].token;
  const read = async runId => (await owner.query(query, [token,workspace,runId])).rows.map(r=>r.item);
  let compressed;
  for (let i=0;i<11;i++) {
    const job = await submit("context-085 编写周报 "+i, {mode:"off"}, chat);
    assert.equal((await job.done()).status,"completed");
    runs.push(job.runId);
    if (compressed) break;
    const rows = await read(job.runId);
    if (rows.filter(r=>r.trace?.phase==="summary").length >= 2) compressed = job.runId;
  }
  assert(compressed && compressed !== runs.at(-1));
  const rows = await read(compressed);
  assert.equal(rows.filter(r=>r.trace?.compressionState).length,1);
  const last = rows.at(-1);
  assert.equal(last.trace.compressionState,"completed");
  assert.equal(last.trace.compressionAt,"after");
  assert(last.trace.compressionMs >= 0);
  assert.equal(last.next.id,runs.at(-1));
  assert.equal(last.next.history,"continued");
  assert.equal(last.next.messages,(await read(runs.at(-1))).find(r=>r.trace?.phase==="dialog").trace.messages);
  assert.equal((await owner.query(query,[token,randomUUID(),compressed])).rowCount,0);
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    const next = async () => (await client.query(query,[token,workspace,compressed])).rows.at(-1).item.next;
    await client.query(`UPDATE workbench_usage.ledger
      SET context_trace=context_trace || '{"history":"permission"}'::jsonb
      WHERE run_id=$1 AND metric='model'`,[last.next.id]);
    assert.deepEqual(await next(),{id:last.next.id,history:"permission"});
    await client.query("UPDATE p1_runs SET status='failed' WHERE id=$1",[last.next.id]);
    assert.equal(await next(),null);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  const {rows:[counts]} = await owner.query(`
    SELECT count(*)::int AS settled FROM workbench_usage.ledger
    WHERE run_id=ANY($1::uuid[]) AND metric='model' AND state='settled'`,[runs]);
  assert.equal(counts.settled,calls.length-start);
  const page = await fetch(process.env.BETTER_AUTH_URL+"/admin/runs?workspace="+workspace+"&kind=chat&run="+compressed,
    {headers:{cookie:traceCookie}});
  assert.equal(page.status,200);
  const html=await page.text();
  assert.match(html,/查看同会话下一轮/);
  assert(html.includes(last.next.id));
  if (process.env.P5_TEST_CHROME) {
    const { withChrome } = await import("../chrome-session.mjs");
    const origin = process.env.BETTER_AUTH_URL;
    await withChrome(origin, async ({ call, evaluate, wait }) => {
      for (const part of traceCookie.split("; ")) {
        const pos = part.indexOf("=");
        await call("Network.setCookie",{url:origin,name:part.slice(0,pos),value:part.slice(pos+1),path:"/",httpOnly:true});
      }
      await call("Page.navigate",{url:page.url});
      await wait(()=>evaluate('!!document.querySelector(".context-event a")'),"compression link");
      assert.equal(await evaluate('document.querySelectorAll(".context-event").length'),1);
      await evaluate('document.querySelector(".context-event a").click()');
      await wait(()=>evaluate(`new URL(location.href).searchParams.get("run")==="${last.next.id}" && !!document.querySelector(".context-overview")`),"next run");
    });
  }
  assert.match(html,/压缩摘要/);
  assert.doesNotMatch(html,/内部摘要标记|编写门店周报|context-085/);
  assert.equal((await api("workbench/chats/"+chat)).title,"编写门店周报");
  for (const q of ["context-085","编写门店周报"]) {
    const results = await api("workbench/chats?q="+encodeURIComponent(q));
    assert.equal(results.find(c=>c.id===chat)?.title,"编写门店周报");
  }
  console.log("Context phases, next turn, protected traces, sidebar title and ledger verified",counts);
}
