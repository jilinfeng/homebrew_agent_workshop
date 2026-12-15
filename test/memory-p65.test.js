import test from "node:test";
import assert from "node:assert/strict";
import { memoryStream } from "../src/agent-runtime/memory-stream.js";
import {
  semanticActions,
  reviewedActions,
  semanticGroups,
  semanticRequest,
} from "../src/capabilities/memory-semantic.js";
import { searchPlan } from "../src/capabilities/memory.js";
import { memorySelection } from "../src/capabilities/memory-runtime.js";

const note = (title, content, id = "a") => ({
  title,
  content,
  id,
  kind: "preference",
  revision: 1,
  locked: false,
  sourceRun: "old",
});
const plan = (text, notes) =>
  semanticRequest(
    "qwen",
    "stub",
    semanticGroups(
      [text].flat().map((prompt, i) => ({ prompt, run_id: String(i), created_at: new Date(i) })),
      null
    ),
    notes
  );
const vote = { op: "REINFORCE", refs: ["S1"], target: "M1" };
const response = (...actions) => ({
  finish_reason: "stop",
  message: { content: JSON.stringify({ actions }) },
});

test("quarantine malformed abstentions and duplicate votes without repairing bad references", async () => {
  const old = [note("出差", "出差必须带上伞")];
  const request = plan("以后出差务必携带雨伞", old);
  const conflict = { ...vote, op: "CONFLICT" };
  for (const r of [response(conflict), response(conflict, conflict), response(vote, vote)]) {
    assert.throws(() => semanticActions(r, request));
    const diagnostic = {};
    assert.deepEqual(await reviewedActions(r, request, diagnostic), []);
    assert.ok(diagnostic.quarantined);
  }
  for (const r of [
    response({ ...conflict, target: "M9" }),
    response({ ...vote, refs: ["S2"] }),
    response({ ...conflict, content: "x" }),
    { ...response(conflict), finish_reason: "length" },
  ])
    await assert.rejects(reviewedActions(r, request));
  const mixed = plan(["以后出差务必携带雨伞", "以后背景用蓝色"], old);
  const writes = await reviewedActions(response(conflict, { op: "ADD", refs: ["S2"] }), mixed);
  assert.deepEqual(
    writes.map((w) => w.content),
    ["以后背景用蓝色"]
  );
});

test("whole predicates preserve modality, conditions, boundaries and units", () => {
  for (const [title, a, b, bad] of [
    ["出差", "出差必须携带雨伞", "出差务必带伞", "出差务必带折叠伞"],
    ["报告", "报告必须附带目录", "报告务必列出章节索引", "报告优先包含目录"],
    ["租车", "租车必须开票", "租用汽车务必开具发票", "租车务必开具电子发票"],
    ["衬衣", "衬衣必须有衣兜", "衬衫务必带有口袋", "衬衫务必有两个口袋"],
    ["买书", "买书优先买硬皮本", "购书首选精装本", "购书首选平装本"],
    ["压缩包", "压缩包必须附上说明书", "打好的文件包务必配有使用指南", "安装盘务必附上说明书"],
    ["合并", "合并必须经过审查", "归并代码务必接受审核", "合并前务必接受审核"],
    ["椅子", "椅子只能选竹材", "座椅只允许挑竹制的", "椅子优先选竹材"],
    ["包裹", "包裹必须超过三公斤", "包裹一定要大于3千克", "包裹必须至少三公斤"],
    ["行李", "行李必须少于八公斤", "行李务必低于8千克", "行李必须少于八斤"],
  ]) {
    const check = (text) => semanticActions(response(vote), plan("以后" + text, [note(title, a)])).length;
    assert.equal(check(b), 1, b);
    assert.equal(check(bad), 0, bad);
  }
  const indoor = note("坐垫", "室内坐垫用黄色");
  const outdoor = note("坐垫", "室外坐垫用蓝色", "b");
  assert.equal(memorySelection([outdoor, indoor], "室内坐垫的颜色").refs[0]?.id, "a");
  assert.deepEqual(memorySelection([outdoor], "室内坐垫的颜色", new Map([["b", 1]])).refs, []);
  const notes = ["必须少于八公斤", "尽量低于六千克", "必须超过三公斤"].map((s, i) =>
    note("行李", "行李" + s, String(i))
  );
  for (const order of [notes, [...notes].reverse()]) {
    for (const [i, query] of ["硬性上限", "建议上限", "硬性下限"].entries())
      assert.equal(memorySelection(order, "行李的" + query).refs[0]?.id, String(i));
  }
});

test("split DSML never reaches deltas or session; normal markup and real tool calls survive", async () => {
  for (const [raw, expected] of [
    ["<｜｜DSML｜｜ calls>secret", "未能完成记忆查询，暂时无法确认这项约定。"],
    ["前文<|DSML| invoke>secret", "前文"],
    ["x < 3 <a> <", "x < 3 <a> <"],
  ]) {
    const msg = (text) => ({
      content: [
        { type: "text", text },
        { type: "toolCall", name: "memory_read" },
      ],
      usage: { totalTokens: 123 },
    });
    const input = Array.from(raw, (delta, i) => ({
      type: "text_delta",
      delta,
      contentIndex: 0,
      partial: msg(raw.slice(0, i + 1)),
    }));
    input.push(
      { type: "text_end", content: raw, partial: msg(raw), contentIndex: 0 },
      { type: "done", message: msg(raw) }
    );
    const result = await Array.fromAsync(memoryStream(input));
    assert.equal(result.map((e) => e.delta).join(""), expected);
    assert.equal(result.at(-2).content, expected);
    assert.deepEqual(result.at(-1).message, msg(expected));
    assert.doesNotMatch(JSON.stringify(result), /DSML|secret/);
  }
});

test("nested titles require an exact lookup and never bypass a condition veto", () => {
  const short = note("备份", "备份保留四周");
  const longer = note("备份目录", "备份目录按年份分组", "long");
  assert.deepEqual(searchPlan([short, longer], "备份目录一般放在哪").rank(), []);
  const plan = searchPlan([short, longer], "本项目备份目录一般放在哪");
  assert.deepEqual(plan.rank(), [longer]);
  assert.ok(plan.permitsLookup(short, { query: "备份" }));
  assert.ok(plan.permitsLookup(short, { id: short.id }));
  assert.ok(!plan.permitsLookup(short, { query: "保留时间" }));
  const soft = note("行李", "行李尽量小于五公斤");
  assert.ok(!searchPlan([soft], "行李的硬性上限").permitsLookup(soft, { query: "行李" }));
});

test("possible duplicate layout is blocked without cross-subject voting or suppressing distinct attributes", () => {
  const add = response({ op: "ADD", refs: ["S1"] });
  const notes = [note("海报", "海报必须竖版")];
  for (const prompt of ["今后宣传画务必让高度大于宽度", "以后宣传画必须按宽大于高排布"]) {
    assert.deepEqual(semanticActions(add, plan(prompt, notes)), []);
    assert.deepEqual(semanticActions(response(vote), plan(prompt, notes)), []);
  }
  assert.equal(
    semanticActions(add, plan("今后宣传画务必让高度大于宽度", [note("海报", "海报必须保存为PNG")])).length,
    1
  );
  assert.equal(semanticActions(add, plan("今后线上宣传画务必让高度大于宽度", notes)).length, 1);
});
