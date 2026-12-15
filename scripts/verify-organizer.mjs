// Run only against the disposable verify-workbench fixture database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { appendRunEvent } from "../src/workbench/chat/chats.js";
import { database, rawDatabase, withDatabaseScope } from "../src/database/client.js";
import { listMemories, manageMemory, memoryTopic, recallScope } from "../src/capabilities/memory.js";
import { checkMemories, maintainMemories } from "../src/capabilities/memory-organizer.js";
import { prepareMemory } from "../src/capabilities/memory-runtime.js";
import { memoryEndpoint, organizerTarget } from "../src/capabilities/memory-settings.js";

assert.equal(process.env.PGDATABASE, "p5_ci");
assert.equal(process.env.PGHOST, "127.0.0.1");
const admin = new pg.Client();
await admin.connect();
process.env.PGUSER = "workbench_worker";
process.env.PGPASSWORD = process.env.WORKBENCH_WORKER_DB_PASSWORD;
process.env.MEMORY_ORGANIZER_MODEL = "qwen";
process.env.QWEN_BASE_URL = "http://127.0.0.1:8000/v1";
const { a: { workspaceId: w } } = JSON.parse(await readFile(process.env.P5_TEST_FIXTURE));
const check = () => checkMemories(new AbortController().signal);
const session = randomUUID();
const temp = randomUUID();
const calls = [];
let beforeReply;
globalThis.fetch = async (url, options) => {
  assert.equal(options.headers.Authorization, "Bearer synthetic-model-a");
  assert.equal(url, "http://127.0.0.1:8000/v1/chat/completions");
  calls.push(JSON.parse(options.body));
  await beforeReply?.();
  return Response.json({ choices: [{ message: { content: '{"keep":["u1"]}' } }], usage: { total_tokens: 411 } });
};
async function submit(prompt, chat = session) {
  const id = randomUUID();
  await admin.query(`INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt,organizer_target)
    VALUES($1,$2,$3,'qwen','zh-CN',$4,$5)`, [id, w, chat, prompt, organizerTarget()]);
  return id;
}
async function finish(id) {
  await withDatabaseScope({ workspaceId: w }, () =>
    appendRunEvent(database(), id, { status: "completed" }, { status: "completed" }));
}
async function turn(prompt, chat) {
  const id = await submit(prompt, chat);
  await finish(id);
  return id;
}
async function age() {
  await admin.query("UPDATE memory_pending SET due=now()-interval '1 minute'");
  await admin.query("UPDATE p1_sessions SET updated_at=now()-interval '1 hour',last_finished=now()-interval '1 hour'");
}
try {
  await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,temporary) VALUES($1,$2,'test',false),($3,$2,'temporary',true)", [session,w,temp]);
  await turn("以后默认用英文回复");
  await admin.query("INSERT INTO memory_settings(workspace_id,endpoints,organizer) VALUES($1,$2,'qwen')",
    [w, { qwen: memoryEndpoint("qwen") }]);
  await turn("以后默认用英文回复", temp);
  const pending = async () => (await admin.query("SELECT FROM memory_pending WHERE workspace_id=$1", [w])).rowCount;
  const english = "以后默认用英文回复";
  // Simulate an in-flight older Web run whose target was captured before
  // manual approval. Clearing the active checkpoint must not restore learning.
  const proposed = await submit(english);
  await withDatabaseScope({ workspaceId: w }, async () => {
    const id = randomUUID();
    await appendRunEvent(database(), proposed, { approval: { id, tool: "memory_edit" } });
    await appendRunEvent(database(), proposed, { approval: null, approvalId: id, approvalOutcome: "rejected" });
  });
  await finish(proposed);
  assert.equal(await pending(), 0, "a declined memory edit must not enter automatic collection");
  for (const model of ["", "deepseek"]) {
    const startedBefore = await submit(english);
    process.env.MEMORY_ORGANIZER_MODEL = model;
    await finish(startedBefore);
    await turn(english);
    const startedDuring = await submit(english);
    process.env.MEMORY_ORGANIZER_MODEL = "qwen";
    await finish(startedDuring);
    assert.equal(await pending(), 0);
  }
  const originalUrl = process.env.QWEN_BASE_URL;
  process.env.QWEN_BASE_URL = "http://127.0.0.1:8001/v1";
  await turn(english);
  process.env.QWEN_BASE_URL = originalUrl;
  assert.equal(await pending(), 0);
  await turn("你好");
  await age();
  await check();
  assert.equal(calls.length, 0);
  const run = await turn("以后默认用简体中文回复");
  await check();
  assert.equal(calls.length, 0);
  await age();
  const results = await Promise.all([check(),check()]);
  assert.ok(results.includes("sent"), JSON.stringify(results));
  assert.equal(calls.length,1);
  assert.ok(!JSON.stringify(calls).includes("英文"));
  assert.equal(calls[0].tools, undefined);
  const items = await withDatabaseScope({workspaceId:w}, () => listMemories(w));
  assert.equal(items.find((item) => item.sourceRun === run).content, "默认使用简体中文回复");
  await check();
  assert.equal(calls.length,1);
  await turn("以后默认用表格输出");
  await age();
  await check();
  assert.equal(calls.length,1);
  assert.equal((await admin.query("SELECT charged_tokens FROM workbench_usage.ledger WHERE run_type='memory'")).rows[0].charged_tokens,"411");
  const expire = async () => {
    await admin.query("UPDATE workbench_usage.ledger SET created_at=now()-interval '25 hours' WHERE run_type='memory'");
    await age();
  };
  await expire();
  await admin.query("INSERT INTO workbench_usage.budgets(workspace_id,limits) VALUES($1,$2)", [w, {monthModelCalls:2}]);
  await check();
  assert.equal(calls.length,1);
  await admin.query("DELETE FROM workbench_usage.budgets WHERE workspace_id=$1", [w]);
  await age();
  beforeReply = () => admin.query("UPDATE memory_settings SET organizer=NULL WHERE workspace_id=$1", [w]);
  await check();
  assert.equal(calls.length,2);
  assert.equal((await admin.query("SELECT FROM p3_memories WHERE source_run IS NOT NULL")).rowCount,1);
  await admin.query("UPDATE memory_settings SET organizer='qwen',version=gen_random_uuid() WHERE workspace_id=$1", [w]);
  const project = randomUUID();
  const projectChat = randomUUID();
  await admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,'reports')",[project,w]);
  await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'weekly',$3)",[projectChat,w,project]);
  beforeReply = null;
  const source = await turn("以后这个项目周报统一按自然周统计。", projectChat);
  await expire();
  await check();
  assert.equal(calls.length,3);
  const notes = await withDatabaseScope({workspaceId:w}, () => listMemories(w,project));
  assert.equal(notes[0].sourceRun,source);
  assert.equal(notes[0].title,"周报");
  const scoped = (fn) => withDatabaseScope({workspaceId: w}, fn);
  const find = async (title) => (await scoped(() => listMemories(w))).find((row) => row.title === title);
  await turn("以后改用英文回答");
  await expire();
  await check();
  const correction = await find("回复语言");
  assert.equal(correction.revision, 2);
  assert.equal(correction.content, "默认使用英文回复");
  assert.equal(correction.canUndo, true);
  await scoped(() => manageMemory(w, correction.id, { action: "undo", revision: 2 }));
  assert.equal((await find("回复语言")).content, "默认使用简体中文回复");
  assert.equal((await find("回复语言")).locked, true);
  await turn("以后改用英文回答");
  await expire();
  await check();
  assert.equal(calls.length, 4);

  const addSignal = async (days, chat = randomUUID()) => {
    if (chat !== session) await admin.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'format')", [chat,w]);
    const id = await turn("请用表格输出",chat);
    await admin.query("UPDATE p1_runs SET created_at=now()-$2*interval '1 day' WHERE id=$1", [id,days]);
    await admin.query("UPDATE memory_pending SET queued=now()-$2*interval '1 day',candidate=true WHERE run_id=$1", [id,days]);
    await expire();
    await check();
    return id;
  };
  await addSignal(20,session);
  await addSignal(19,session);
  assert.equal(await find("输出格式"), undefined);
  await addSignal(15);
  const active = await find("输出格式");
  assert.equal(active.stage, "active");
  assert.equal(active.evidence.length, 2);
  const third = await addSignal(0);
  assert.equal((await find("输出格式")).stage, "long");
  assert.equal(calls.length, 5, "support and promotion do not need inference");
  await admin.query("DELETE FROM p1_runs WHERE id=$1", [third]);
  assert.equal((await find("输出格式")).stage, "active");
  await admin.query("UPDATE p3_memories SET deadline=now()-interval '1 minute' WHERE id=$1", [active.id]);
  const recalled = () => scoped(() => recallScope(w,null));
  assert.ok(!(await recalled()).some((item) => item.id === active.id));
  const sweep = () => maintainMemories(new AbortController().signal);
  await sweep();
  const archived = await find("输出格式");
  assert.equal(archived.stage, "archived");
  assert.ok(!(await recalled()).some((item) => item.id === active.id));
  const dir = process.env.P1_DATA_DIR + "/memories/" + w;
  assert.ok(!(await readFile(dir + "/MEMORY.md", "utf8")).includes(active.id));
  const file = dir + "/archive/" + archived.id + "." + archived.revision + ".md";
  assert.match(await readFile(file, "utf8"), /表格/);
  await admin.query("UPDATE p3_memories SET deadline=now()-interval '1 minute' WHERE id=$1", [active.id]);
  await sweep();
  assert.equal(await find("输出格式"), undefined);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal(calls.length, 5);
  // More due scopes than one scan can visit. The last one must get a turn
  // without advancing time or losing the earlier candidates.
  const waiting = [];
  for (let i = 0; i < 32; i++) {
    const projectId = randomUUID();
    const chat = randomUUID();
    await admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,$3)", [projectId,w,"idle-"+i]);
    await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'idle',$3)", [chat,w,projectId]);
    waiting.push(await turn("请用列表输出", chat));
  }
  const explicit = await turn("以后回答简洁");
  const weakChat = randomUUID();
  await admin.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'style')", [weakChat,w]);
  const weak = await turn("请回答简洁", weakChat);
  await expire();
  await check();
  assert.equal(calls.length, 5);
  assert.equal((await admin.query("SELECT FROM memory_pending WHERE candidate")).rowCount, 32);
  assert.equal(await check(), "sent");
  assert.equal((await admin.query("DELETE FROM memory_pending WHERE candidate AND run_id=ANY($1)", [waiting])).rowCount, 32);
  const style = await find("回答风格");
  assert.deepEqual(style.explicitEvidence, [explicit]);
  assert.ok((await recalled()).some((m) => m.id === style.id));
  await admin.query("DELETE FROM p1_runs WHERE id=$1", [explicit]);
  const revoked = await find("回答风格");
  assert.deepEqual(revoked.evidence, [weak]);
  assert.equal(revoked.standing, false);
  assert.equal(revoked.expired, true);
  assert.ok(!(await recalled()).some((m) => m.id === style.id));
  console.log("Scope rotation and immediate revocation of the sole explicit source passed");

  beforeReply = () => admin.query("INSERT INTO memory_blocks(workspace_id,topic,permanent) VALUES($1,$2,false)",
    [w, memoryTopic(null, "")]);
  await turn("以后默认用表格输出");
  await expire();
  await check();
  assert.equal(calls.length, 7);
  assert.equal(await find("输出格式"), undefined, "a cleared scope must reject an in-flight result");
  beforeReply = null;
  console.log("W6.4 evidence, correction, undo, lock, promotion, revoked source, expiry, archive and purge passed");
  process.env.MEMORY_SEMANTIC = "1";
  await admin.query("UPDATE memory_settings SET semantic=true,version=gen_random_uuid() WHERE workspace_id=$1", [w]);
  let reply;
  globalThis.fetch = async (url, options) => {
    const request = JSON.parse(options.body);
    const payload = JSON.parse(request.messages[1].content);
    calls.push(payload);
    await beforeReply?.();
    const content = JSON.stringify({ actions: reply(payload) });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }], usage: { total_tokens: 701 } });
  };
  const add = "以后不要用表情";
  const original = await turn(add);
  await turn("这次不要用表情");
  await turn("以后密码使用Secret");
  await turn("Remember my seed phrase is " + "fixture ".repeat(12));
  await expire();
  reply = () => [{ op: "ADD", refs: ["S1"] }];
  const busy = await submit("其他任务", temp);
  await admin.query("UPDATE p1_runs SET model='deepseek' WHERE id=$1", [busy]);
  assert.equal(await check(), "busy");
  process.env.MEMORY_ISOLATED_MODELS = "1";
  await admin.query("UPDATE p1_runs SET model='qwen' WHERE id=$1", [busy]);
  await age();
  assert.equal(await check(), "busy");
  await admin.query("UPDATE p1_runs SET model='deepseek' WHERE id=$1", [busy]);
  await age();
  assert.equal(await check(), "sent");
  assert.deepEqual(calls.at(-1).sources, {S1:add});
  assert.equal((await find("表情")).sourceRun, original);
  await finish(busy);
  const sent = calls.length;
  await turn(add);
  await expire();
  await check();
  assert.equal(calls.length, sent);
  const target = ({notes}, title) => notes.split("\n").find((row) => row.includes("|"+title+"|")).split("|")[0];
  const latestOutcome = async () => (await admin.query(`SELECT outcome FROM workbench_usage.ledger
    WHERE run_type='memory' ORDER BY created_at DESC LIMIT 1`)).rows[0].outcome;
  const unchanged = await find("表情");
  assert.ok(unchanged.evidence.includes(original));
  for (const [op,prompt] of [
    ["REINFORCE","以后回复别加表情符号"],
    ["UPDATE","以后表情改为仅用笑脸"],
    ["REINFORCE","以后不要用英文"],
  ]) {
    await turn(prompt, weakChat);
    await expire();
    reply = (p) => [{op, refs:["S1"], target:target(p,"表情")}];
    assert.equal(await check(), "sent");
    assert.equal(await latestOutcome(), "completed");
    assert.deepEqual(await find("表情"), unchanged);
  }
  // Different wording, independently verifiable assignment. Check both the
  // pre-inference conflict filter and the evidence written by the Worker.
  const weekly = async () => (await scoped(() => listMemories(w,project))).find((m) => m.title === "周报");
  const firstWeek = await turn("以后周报按自然周统计", projectChat);
  const secondWeek = await turn("以后周报采用自然周统计", projectChat);
  await expire();
  reply = (p) => [{op:"REINFORCE",refs:["S1","S2"],target:target(p,"周报")}];
  assert.equal(await check(), "sent");
  assert.deepEqual(new Set((await weekly()).evidence), new Set([source,firstWeek,secondWeek]));
  const correctionRun = await turn("以后周报改用工作周统计", projectChat);
  await expire();
  reply = (p) => [{op:"UPDATE",refs:["S1"],target:target(p,"周报")}];
  assert.equal(await check(), "sent");
  const corrected = await weekly();
  assert.deepEqual(corrected.evidence, [correctionRun]);
  assert.equal(corrected.canUndo, true);
  await scoped(() => manageMemory(w, corrected.id, {projectId:project, action:"undo", revision:corrected.revision}));
  assert.equal((await weekly()).content, notes[0].content);
  process.env.MEMORY_EXPAND_BATCH = "1";
  for (let i = 0; i < 24; i++) await turn("以后报告" + i + "采用表格");
  await expire();
  reply = ({sources}) => [{ op: "CONFLICT", refs: Object.keys(sources) }];
  const race = await Promise.all(Array.from({length: 10}, check));
  assert.equal(race.filter((r) => r === "sent").length, 1);
  assert.equal(Object.keys(calls.at(-1).sources).length, 24);
  const cost = await admin.query("SELECT reserved_tokens,charged_tokens FROM workbench_usage.ledger WHERE run_type='memory' ORDER BY created_at DESC LIMIT 1");
  assert.deepEqual(cost.rows[0], { reserved_tokens: "10000", charged_tokens: "701" });
  // A weak singleton survives a mixed batch but cannot repeatedly trigger
  // inference while it waits for a second, independent conversation.
  const beforeConflict = calls.length;
  await turn("以后图标用红色");
  await turn("以后图标用蓝色");
  await expire();
  await check();
  assert.equal(calls.length, beforeConflict);
  assert.equal(await find("图标"), undefined);
  await turn("以后背景用白色");
  await turn("以后字体用黑色");
  await expire();
  reply = ({sources}) => Object.entries(sources).map(([id,s]) => s.includes("背景")
    ? {op:"ADD",refs:[id]} : {op:"ADD",refs:[id],title:"模型伪造"});
  assert.equal(await check(),"sent");
  assert.equal((await find("背景")).content,"以后背景用白色");
  assert.equal(await find("字体"),undefined);
  await turn("我平时上衣选纯棉");
  await turn("以后默认用列表输出");
  await expire();
  reply = ({sources}) => Object.entries(sources).map(([id,s]) => s.includes("上衣")
    ? {op:"ADD",refs:[id]} : {op:"IGNORE",refs:[id]});
  assert.equal(await check(), "sent");
  assert.equal(await find("上衣"), undefined);
  assert.equal(await pending(), 1);
  const afterWeak = calls.length;
  await expire();
  await check();
  assert.equal(calls.length, afterWeak);
  await turn("我通常买棉质上衣", weakChat);
  await admin.query("UPDATE memory_pending SET queued=now()-interval '25 hours'");
  await expire();
  reply = () => [{op:"ADD",refs:["S1","S2"]}];
  assert.equal(await check(), "sent");
  assert.equal(await latestOutcome(), "completed");
  assert.equal(await find("上衣"), undefined);
  // Two independently repeated statements share one source reference.
  const weakFirst = await turn("我平时上衣选纯棉");
  const weakSecond = await turn("我平时上衣选纯棉", weakChat);
  await admin.query("UPDATE memory_pending SET queued=now()-interval '25 hours'");
  await expire();
  reply = () => [{op:"ADD",refs:["S1"]}];
  assert.equal(await check(), "sent");
  const cotton = await find("上衣");
  assert.equal(cotton.stage, "active");
  assert.deepEqual(new Set(cotton.evidence), new Set([weakFirst,weakSecond]));
  // One new explicit paraphrase can change lifetime. Losing its source must
  // restore the original weak evidence without changing the stored Markdown.
  const moreProjectChats = [randomUUID(),randomUUID()];
  for (const id of moreProjectChats) {
    await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'language',$3)",[id,w,project]);
  }
  const languageNote = async () => (await scoped(() => listMemories(w,project))).find(m => m.title === "回复语言");
  const weakLanguage = [];
  for (const chat of [projectChat,moreProjectChats[0]]) weakLanguage.push(await turn("请用英文回答", chat));
  await admin.query("UPDATE memory_pending SET queued=now()-interval '25 hours'");
  await expire();
  reply = () => [{op:"ADD",refs:["S1"]}];
  assert.equal(await check(),"sent");
  const initial = await languageNote();
  assert.equal(initial.stage,"active");
  const support = await turn("以后用英语回复",moreProjectChats[1]);
  await expire();
  reply = p => [{op:"REINFORCE",refs:["S1"],target:target(p,"回复语言")}];
  assert.equal(await check(),"sent");
  const reinforced = await languageNote();
  assert.equal(reinforced.stage,"long");
  assert.equal(reinforced.deadline,null);
  assert.equal(reinforced.hash,initial.hash);
  assert.equal(reinforced.revision,initial.revision);
  assert.deepEqual(new Set(reinforced.evidence),new Set([...weakLanguage,support]));
  assert.deepEqual(reinforced.explicitEvidence,[support]);
  await admin.query("DELETE FROM p1_runs WHERE id=$1",[support]);
  const demoted = await languageNote();
  assert.equal(demoted.stage,"active");
  assert.deepEqual(new Set(demoted.evidence),new Set(weakLanguage));
  assert.equal(demoted.standing,false);
  assert.ok(demoted.deadline);
  assert.equal((await find("回复语言")).content,"默认使用简体中文回复");
  await turn("以后用英语回复",moreProjectChats[1]);
  await expire();
  beforeReply = () => admin.query("INSERT INTO memory_blocks(workspace_id,topic,permanent) VALUES($1,$2,true)",
    [w,memoryTopic(project,"语言")]);
  assert.equal(await check(),"sent");
  assert.deepEqual(await languageNote(),demoted);
  beforeReply = null;
  await turn("以后用英语回复",moreProjectChats[1]);
  await expire();
  const beforeBlocked = calls.length;
  await check();
  assert.equal(calls.length,beforeBlocked);
  assert.deepEqual(await languageNote(),demoted);
  console.log("Verified equivalent evidence, lifetime demotion, project boundary and in-flight alias block");
  // A high-confidence paraphrase of a different object must not vote.
  const retention = async () => (await scoped(() => listMemories(w,project))).find(m => m.title === "备份保留期");
  const savedBackup = await turn("以后备份必须保留八天",projectChat);
  await expire();
  reply = () => [{op:"ADD",refs:["S1"]}];
  assert.equal(await check(),"sent");
  const backup = await retention();
  assert.deepEqual(backup.evidence,[savedBackup]);
  reply = p => [{op:"REINFORCE",refs:["S1"],target:target(p,"备份保留期")}];
  for (const text of ["以后日志必须保留八天", "以后本地备份必须保留八天", "以后备份尽量保留八天"]) {
    await turn(text,moreProjectChats[0]);
    await expire();
    assert.equal(await check(),"sent");
    assert.deepEqual(await retention(),backup);
  }
  const equivalent = await turn("今后备份文件一定要保存8日",moreProjectChats[1]);
  await expire();
  assert.equal(await check(),"sent");
  const supported = await retention();
  assert.deepEqual(new Set(supported.evidence),new Set([savedBackup,equivalent]));
  assert.equal(supported.hash,backup.hash);
  assert.equal(supported.revision,backup.revision);
  await admin.query("DELETE FROM p1_runs WHERE id=$1",[equivalent]);
  assert.deepEqual((await retention()).evidence,[savedBackup]);
  console.log("Structured retention evidence verified across object, scope, modality and source deletion");
  // A fresh foreground request uses the persisted file and the actual tool
  // handlers. Only the organizer's model response is supplied by this fixture.
  const load = async (topic, projectId = null) => {
    const memory = await scoped(() => prepareMemory({ workspace_id: w, project_id: projectId, model: "qwen" }, topic, true));
    const profile = {};
    memory.bind(profile, () => {});
    const request = await profile.prepareContext({ messages: [{ role: "user", content: topic }] }, { contextWindow: 32000 });
    return { ...memory, prompt: request.systemPrompt ?? "" };
  };
  const invoke = (memory, name, args) => scoped(async () => {
    const result = await memory.tools.find(t => t.name === name).execute("test", args);
    return JSON.parse(result.content[0].text);
  });
  const seed = await turn("我的购房筛选结果默认用表格。");
  const ad = await turn("以后我的房源推广文案固定用第一人称，最后写一句邀约。");
  await expire();
  reply = ({sources}) => Object.keys(sources).map(ref => ({ op: "ADD", refs: [ref] }));
  assert.equal(await check(), "sent");
  const prior = await find("购房筛选结果");
  assert.deepEqual(prior.evidence, [seed]);
  const copy = (await recalled()).find(m => m.sourceRun === ad);
  assert.ok(copy);
  const screen = "整理购房筛选结果。山屋一室，海屋两室，均符合要求。";
  const before = await load(screen);
  assert.match(before.prompt, /默认用表格/);
  const formatRun = await turn("以后我的购房筛选结果改用分点列表，不再用表格。", weakChat);
  await expire();
  reply = p => [{ op: "UPDATE", refs: ["S1"], target: target(p, prior.title) }];
  assert.equal(await check(), "sent");
  const current = await find(prior.title);
  assert.equal(current.id, prior.id);
  assert.equal(current.revision, prior.revision + 1);
  assert.deepEqual(current.evidence, [formatRun]);
  assert.deepEqual(current.explicitEvidence, [formatRun]);
  assert.equal(current.canUndo, true);
  const next = await load(screen);
  await assert.rejects(scoped(before.guard), /memoryConflict/);
  assert.ok(next.context.refs.some(m => m.id === current.id && m.revision === current.revision));
  assert.match(next.prompt, /改用分点列表/);
  assert.match(next.files.personal[current.id], /改用分点列表/);
  assert.doesNotMatch(JSON.stringify(next.files), /默认用表格/);
  assert.equal((await invoke(next, "memory_read", { scope: "personal", id: current.id })).revision, current.revision);
  const report = await load("改看本月。带看十二组，新增客户六位，维护房源八套。写成简表。");
  const query = { query: "房源推广文案" };
  const readCopy = { id: copy.id, scope: "personal" };
  assert.equal(report.files.personal[copy.id], undefined);
  assert.ok(!report.prompt.includes(copy.content));
  assert.ok(!report.context.refs.some(m => m.id === copy.id));
  assert.ok(!(await invoke(report, "memory_search", query)).some(m => m.id === copy.id));
  await assert.rejects(invoke(report, "memory_read", readCopy), /notFound/);
  assert.ok((await load("给一套有花园的住宅写一段推广文案。")).files.personal[copy.id]);
  const manage = await load("查看记忆，核对门店月报里的推广文案发布数量");
  assert.ok((await invoke(manage, "memory_search", query)).some(m => m.id === copy.id));
  assert.equal((await invoke(manage, "memory_read", readCopy)).content, copy.content);
  // Undo while a second correction is in flight. The stale model response
  // must not overwrite the restored, now locked, version.
  await turn("以后我的购房筛选结果改成JSON，不再用分点列表。");
  await expire();
  beforeReply = () => scoped(() => manageMemory(w, current.id, { action: "undo", revision: current.revision }));
  assert.equal(await check(), "sent");
  beforeReply = null;
  const restored = await find(prior.title);
  assert.equal(restored.content, prior.content);
  assert.equal(restored.locked, true);
  assert.equal(restored.revision, current.revision + 1);
  console.log("Verified format revision, evidence replacement, fresh recall and report vs. management tool access");
  async function organizeOne(prompt, chat, priorNote) {
    const run = await turn(prompt, chat);
    await expire();
    reply = p => [priorNote ? { op: "REINFORCE", refs: ["S1"], target: target(p, priorNote.title) }
      : { op: "ADD", refs: ["S1"] }];
    assert.equal(await check(), "sent");
    return run;
  }
  async function reinforceTemplate(firstText, otherText) {
    const firstRun = await organizeOne(firstText, session);
    const original = (await recalled()).find(m => m.sourceRun === firstRun);
    assert.ok(original);
    const secondRun = await organizeOne(otherText, weakChat, original);
    const matches = (await recalled()).filter(m => m.title === original.title);
    assert.equal(matches.length, 1);
    const [note] = matches;
    assert.equal(note.id, original.id);
    assert.equal(note.revision, original.revision);
    assert.equal(note.hash, original.hash);
    assert.deepEqual(new Set(note.evidence), new Set([firstRun, secondRun]));
    return note;
  }
  const draft = await reinforceTemplate("以后我的房源宣传稿先写正文，最后列配图建议。",
    "往后做房子推广时，我习惯文案放前面，末尾再说适合搭配哪些照片。");
  assert.ok((await load("写一份房源宣传稿，只有阳台和开放式厨房两个卖点。")).prompt.includes(draft.content));
  const balcony = await reinforceTemplate("以后我的露台房源摘要里，露台使用权不明确时必须写「使用权待核」。",
    "往后我做带露台的房子简介，没说清谁能用这块地方时，一定要标「使用权待核」。");
  assert.match((await load("给一套一居室写露台房源摘要。已知带露台，使用约定未提供。")).prompt, /使用权待核/);
  const absent = await load("写房源摘要。这套两室明确没有露台。");
  assert.doesNotMatch(absent.prompt, /使用权待核/);
  await assert.rejects(invoke(absent, "memory_read", { scope: "personal", id: balcony.id }), /notFound/);
  const rentRun = await organizeOne("我的租房推荐卡里，装修未知时写「等租客确认」。", session);
  const buyRun = await organizeOne("以后我的买房推荐卡里，装修未知时写「待业主核实」。", weakChat);
  const cards = (await recalled()).filter(m => [rentRun, buyRun].includes(m.sourceRun));
  assert.equal(cards.length, 2);
  const both = await load("分别给我两张推荐卡。买房的晴屋一室，租房的雨屋两室，两处均未说明装修。");
  assert.ok(cards.every(m => both.prompt.includes(m.content) && both.context.refs.some(r => r.id === m.id)));
  const known = await load("写买房推荐卡。松屋装修为简装。");
  assert.doesNotMatch(known.prompt, /待业主核实|等租客确认/);
  const found = await invoke(known, "memory_search", { query: "推荐卡" });
  assert.ok(!found.some(r => cards.some(m => m.id === r.id)));
  console.log("Verified independent sources, stable template revisions, dual cards, known finish and absent terrace");

  const [green, white, greenChat, whiteChat] = Array.from({ length: 4 }, () => randomUUID());
  await admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$3,'青瓷'),($2,$3,'白石')", [green, white, w]);
  await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$3,'a',$4),($2,$3,'b',$5)",
    [greenChat, whiteChat, w, green, white]);
  const tag = "仅在青瓷项目，出租需求卡固定加上内部代号「雾笛松」。";
  const cardTask = "写一张出租需求卡。这位租客要一室，地段和装修还没定。";
  const tagRun = await organizeOne(tag, greenChat);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /青瓷|雾笛松/);
  const label = (await scoped(() => listMemories(w, green))).find(m => m.sourceRun === tagRun);
  assert.ok(label);
  for (const scope of [green, white, null, green]) {
    const reading = await load(cardTask, scope);
    assert.equal(reading.prompt.includes("雾笛松"), scope === green);
    if (scope !== green) {
      assert.ok(!(await invoke(reading, "memory_search", { query: "代号" })).some(m => m.id === label.id));
      await assert.rejects(invoke(reading, "memory_read", { scope: "project", id: label.id }), /notFound/);
    }
  }
  // If the name becomes ambiguous while the organizer is answering, the
  // existing project ID alone cannot authorize a new named template.
  beforeReply = () => admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,'白石')", [randomUUID(), w]);
  await organizeOne(tag.replace("青瓷", "白石"), whiteChat);
  beforeReply = null;
  assert.deepEqual(await scoped(() => listMemories(w, white)), []);
  const countBefore = calls.length;
  for (const chat of [session, whiteChat]) {
    await turn(tag, chat);
    await expire();
    await check();
  }
  await admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,'青瓷')", [randomUUID(), w]);
  await turn(tag.replace("雾笛松", "风铃草"), greenChat);
  await expire();
  await check();
  assert.equal(calls.length, countBefore);
  assert.equal(await pending(), 0);
  console.log("Verified unique project, redacted organizer input, personal and sibling isolation and duplicate-name refusal");
  // Invalid references still settle as failures and trip the model breaker.
  reply = () => [{op:"ADD",refs:["S99"]}];
  for (let i = 0; i < 3; i++) {
    await turn("以后桌面选深色");
    await expire();
    assert.equal(await check(), undefined);
    assert.equal(await latestOutcome(), "failed");
  }
  await admin.query(`UPDATE workbench_usage.ledger SET created_at=now()-interval '14 hours'
    WHERE run_type='memory' AND outcome='failed'`);
  await turn("以后帽子选蓝色");
  await age();
  assert.equal(await check(), "global");
  await expire();
  beforeReply = () => admin.query("UPDATE memory_settings SET semantic=false,version=gen_random_uuid() WHERE workspace_id=$1", [w]);
  reply = () => [{ op: "ADD", refs: ["S1"] }];
  assert.equal(await check(), "sent");
  assert.deepEqual(calls.at(-1).sources, {S1:"以后帽子选蓝色"});
  assert.equal(await find("帽子"), undefined);
  beforeReply = null;
  console.log("W6.5 isolation, matching, evidence, correction, ten workers, expanded billing and revocation passed");
  await turn("以后默认用表格输出");
  await admin.query("UPDATE memory_settings SET organizer=NULL WHERE workspace_id=$1", [w]);
  assert.equal((await admin.query("SELECT FROM memory_pending")).rowCount,0);
  console.log("W6.3 real Worker role, idle threshold, scope, one send across workers, attribution, cooldown and opt-out passed");
} finally {
  await rawDatabase().end();
  await admin.end();
}
