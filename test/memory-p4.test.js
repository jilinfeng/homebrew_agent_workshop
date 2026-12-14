import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  semanticGroups,
  semanticRequest,
  semanticActions,
  reviewedActions,
} from "../src/capabilities/memory-semantic.js";
import { memorySelection } from "../src/capabilities/memory-runtime.js";
import { compareClaims, parseClaim } from "../src/capabilities/memory-claims.js";
import { searchMemories } from "../src/capabilities/memory.js";

const old = (title, content, id = "a") => ({
  id,
  title,
  content,
  summary: content,
  kind: "preference",
  revision: 3,
  sourceRun: "previous",
  locked: false,
});
const target = old("表单", "表单必须填写姓名");
const prompt = "以后表单务必填上名字";
function plan(text = prompt, notes = [target]) {
  const entries = semanticGroups(
    [text].flat().map((prompt, i) => ({ prompt, run_id: "r" + i, created_at: new Date(i) })),
    null
  );
  return semanticRequest("qwen", "stub", entries, notes);
}
const vote = { op: "REINFORCE", refs: ["S1"], target: "M1" };
const response = (...actions) => ({
  finish_reason: "stop",
  message: { content: JSON.stringify({ actions }) },
});
const choice = response(vote);

test("open reinforcement requires two complete bidirectional checks and immutable evidence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nli-"));
  const path = join(dir, "sock");
  const previous = process.env.MEMORY_NLI_SOCKET;
  const packets = [];
  let reply = "[[0.995,1],[1,0.97]]";
  const server = createServer((s) => {
    s.on("error", () => {});
    let data = "";
    s.setEncoding("utf8").on("data", (chunk) => {
      data += chunk;
      if (!data.endsWith("\n")) return;
      packets.push(JSON.parse(data));
      if (reply) s.end(reply + "\n");
    });
  });
  await new Promise((resolve) => server.listen(path, resolve));
  t.after(async () => {
    if (previous === undefined) delete process.env.MEMORY_NLI_SOCKET;
    else process.env.MEMORY_NLI_SOCKET = previous;
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  delete process.env.MEMORY_NLI_SOCKET;
  assert.deepEqual(await reviewedActions(choice, plan()), []);
  process.env.MEMORY_NLI_SOCKET = path;
  const status = {};
  const [accepted] = await reviewedActions(choice, plan(), status);
  assert.equal(status.supported, 1);
  assert.deepEqual(packets, [
    [
      ["表单必须填写姓名", "表单务必填上名字"],
      ["填写姓名", "填上名字"],
    ],
  ]);
  assert.equal(accepted.id, target.id);
  assert.equal(accepted.content, target.content);
  assert.deepEqual(accepted.explicitRuns, ["r0"]);
  const [saved] = semanticActions(response({ op: "ADD", refs: ["S1"] }), plan("以后表单必须填写姓名", []));
  assert.equal(saved.title, "表单");
  assert.deepEqual(await reviewedActions(response({ ...vote, op: "UPDATE" }), plan()), []);
  for (const text of [
    "以后表单尽量填上名字",
    "以后周末表单务必填上名字",
    "以后表单务必不要填上名字",
    "以后表单务必填上两个名字",
    "以后表单务必填上名字或昵称",
    "以后表单务必填上名字仅限工作日",
    "以后表单务必填上名字并盖章",
    "以后名单务必填上名字",
    "以后表单务必改用名字",
  ]) {
    assert.deepEqual(await reviewedActions(choice, plan(text)), [], text);
  }
  for (const patch of [{ locked: true }, { sourceRun: null }, { summary: "表单要求" }])
    await assert.rejects(
      reviewedActions(choice, plan(prompt, [{ ...target, ...patch }])),
      /Invalid semantic/
    );
  for (const patch of [{ kind: "decision" }, { title: "借阅证" }])
    assert.deepEqual(await reviewedActions(choice, plan(prompt, [{ ...target, ...patch }])), []);
  assert.deepEqual(
    await reviewedActions(choice, plan(prompt, [target, old("其他", "表单必须提供照片", "b")])),
    []
  );
  const pending = plan([
    prompt,
    ...Array.from({ length: 17 }, (_, i) => "以后箱子" + i + "采用蓝色"),
    "以后表单填写昵称",
  ]);
  assert.ok(!pending.batch.some((s) => s.text.includes("昵称")));
  assert.deepEqual(
    await reviewedActions(
      response(vote, ...pending.batch.slice(1).map((_, i) => ({ op: "IGNORE", refs: ["S" + (i + 2)] }))),
      pending
    ),
    []
  );
  assert.deepEqual(
    await reviewedActions(choice, plan("以后会议最多十五分钟", [old("会议", "会议至少十五分钟")])),
    []
  );
  assert.equal(packets.length, 1);
  const neutral = plan("以后演讲提纲注明出处", [old("演讲提纲", "演讲提纲标注资料来源")]);
  assert.equal((await reviewedActions(choice, neutral))[0]?.id, "a");
  assert.deepEqual(packets.at(-1)[1], ["标注资料来源", "注明出处"]);
  assert.deepEqual(
    await reviewedActions(
      choice,
      plan("以后演讲提纲必须注明出处", [old("演讲提纲", "演讲提纲标注资料来源")])
    ),
    []
  );
  for (reply of [
    "[[1,0.994],[1,1]]",
    "[[1,1],[0.969,1]]",
    "[[1,1]]",
    "[[1,1],[1,2]]",
    "[[1,1],[1,true]]",
    "{",
    "x".repeat(9000),
    "",
  ]) {
    assert.deepEqual(await reviewedActions(choice, plan()), []);
  }
  process.env.MEMORY_NLI_SOCKET = join(dir, "missing");
  assert.deepEqual(await reviewedActions(choice, plan()), []);
  assert.equal(
    (await reviewedActions(choice, plan("以后会议最多十五分钟", [old("会议", "会议最多一刻钟")])))[0].id,
    "a"
  );
});

test("duration corrections require distinct exact units and never promote ranges", () => {
  const result = (text) =>
    semanticActions(response({ ...vote, op: "UPDATE" }), plan(text, [old("提醒间隔", "提醒间隔用30分钟")]));
  assert.equal(result("以后提醒间隔改为两刻钟").length, 0);
  assert.equal(result("以后提醒间隔改为一小时").length, 1);
  for (const value of ["至少一小时", "1分", "一小时左右", "一个月", "半小时", "半小时并响铃"])
    assert.deepEqual(result("以后提醒间隔改为" + value), []);
});

test("recall separates mandatory and advisory notes without overriding scope or explicit search", () => {
  const soft = old("包裹", "包裹最好低于五公斤"),
    hard = old("包裹", "包裹必须低于五公斤", "b");
  const ids = (query, notes) => memorySelection(notes, query, new Map([["a", 0.99]])).refs.map((r) => r.id);
  assert.deepEqual(ids("包裹的硬性限制", [soft, hard]), ["b"]);
  assert.deepEqual(ids("包裹最好多重", [hard, soft]), ["a"]);
  for (const flags of [{ locked: true }, { projectId: "p" }])
    assert.deepEqual(ids("包裹的硬性限制", [{ ...soft, ...flags }, hard]), []);
  for (const query of ["包裹是谁发明的", "包裹有什么用途", "如何辨别包裹受潮"]) {
    assert.deepEqual(ids(query, [soft]), []);
    assert.deepEqual(searchMemories([soft], query), [soft]);
  }
  assert.deepEqual(ids("按我之前的约定，包裹有什么要求", [hard]), ["b"]);
});
test("whole predicates preserve event direction, ingredient, order and strength", () => {
  for (const [a, b, c] of [
    ["入睡后开灯", "睡觉之后把灯打开", "入睡之前把灯打开"],
    ["咖啡不加牛奶", "喝coffee时免牛乳", "咖啡加牛乳"],
    ["勺子优先竹材", "汤匙首选竹制的", "勺子必须选竹材"],
    ["照片按拍摄时刻升序排列", "相片依照拍摄时间由早到晚排序", "相片按拍摄时间由晚到早排序"],
    ["报告单面打印", "报告只印在纸的一侧", "报告双面打印"],
  ]) {
    assert.equal(compareClaims(parseClaim(a), parseClaim(b)), "equivalent", b);
    assert.notEqual(compareClaims(parseClaim(a), parseClaim(c)), "equivalent", c);
  }
});
