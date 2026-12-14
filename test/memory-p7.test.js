import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  semanticRequest,
  semanticGroups,
  reviewedActions,
  semanticActions,
} from "../src/capabilities/memory-semantic.js";
import { openPair, checkPairs } from "../src/capabilities/memory-nli.js";

const old = ["", "会议纪要", "必须", "注明", "负责人"];
const fresh = ["", "例会记录", "务必", "写明", "责任担当者"];
const note = (title, content, id = "a") => ({
  title,
  content,
  id,
  kind: "preference",
  sourceRun: "r",
  locked: false,
  revision: 1,
});
function request(a = old, b = fresh, others = []) {
  const inputs = semanticGroups(
    [{ prompt: "以后" + b.join(""), created_at: new Date(0), run_id: "next" }],
    null,
  );
  return semanticRequest("deepseek", "stub", inputs, [note(a[1], a.join("")), ...others]);
}
const action = { op: "REINFORCE", refs: ["S1"], target: "M1" };
const choice = (patch = {}) => ({
  finish_reason: "stop",
  message: { content: JSON.stringify({ actions: [{ ...action, ...patch }] }) },
});
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "p7-"));
  const path = join(dir, "nli.sock");
  const saved = process.env.MEMORY_NLI_SOCKET;
  const received = [];
  const state = { received, score: () => [1, 1] };
  const server = createServer((socket) => {
    socket.on("error", () => {});
    let data = "";
    socket.setEncoding("utf8").on("data", (s) => {
      data += s;
      if (!data.endsWith("\n")) return;
      const rows = JSON.parse(data);
      received.push(rows);
      socket.end(JSON.stringify(rows.map((_, i) => state.score(i))) + "\n");
    });
  });
  await new Promise((resolve) => server.listen(path, resolve));
  process.env.MEMORY_NLI_SOCKET = path;
  t.after(async () => {
    if (saved === undefined) delete process.env.MEMORY_NLI_SOCKET;
    else process.env.MEMORY_NLI_SOCKET = saved;
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return state;
}
test("bound slots require independent checks of sentence, predicate, new name and value in both directions", async (t) => {
  const f = await fixture(t);
  const p = request();
  const packet = JSON.parse(p.body);
  assert.match(packet.messages[0].content, /spans/);
  assert.doesNotMatch(packet.messages[0].content, /slots/);
  assert.deepEqual(JSON.parse(packet.messages[1].content).spans, { M1: old, S1: fresh });
  const proposal = choice({ slots: [old, fresh] });
  assert.deepEqual(semanticActions(proposal, p), []);
  const diagnostic = {};
  const [entry] = await reviewedActions(proposal, p, diagnostic);
  assert.equal(entry.content, old.join(""));
  assert.deepEqual(entry.runs, ["next"]);
  assert.deepEqual(entry.openNames.sort(), [old[1], fresh[1]].sort());
  assert.equal(diagnostic.supported, 1);
  assert.equal(diagnostic.extracted, 1);
  assert.deepEqual(f.received[0], [
    [old.join(""), "例会记录必须写明责任担当者"],
    ["注明负责人", "写明责任担当者"],
    ["会议纪要", "例会记录"],
    ["负责人", "责任担当者"],
  ]);
  for (let i = 0; i < 4; i++)
    for (const direction of [0, 1]) {
      f.score = (j) => [0, 1].map((k) => (i === j && direction === k ? 0.94 : 1));
      assert.deepEqual(await reviewedActions(proposal, p), []);
    }
  const dropped = {};
  delete process.env.MEMORY_NLI_SOCKET;
  assert.deepEqual(await reviewedActions(proposal, p, dropped), []);
  assert.doesNotMatch(JSON.parse(request().body).messages[0].content, /spans/);
});
test("malformed or ungrounded slots and protected facts never reach independent inference", async (t) => {
  const f = await fixture(t);
  for (const slots of [
    null,
    [],
    [fresh, old],
    [old, ["", "例会记录", "务必", "写明", "负责人"]],
    [old, [...fresh, ""]],
    [old, ["", {}, "", "", ""]],
  ]) {
    const status = {};
    assert.deepEqual(await reviewedActions(choice({ slots }), request(), status), []);
    assert.equal(status.ungrounded, 1);
  }
  for (const b of [
    ["周末", "例会记录", "务必", "写明", "责任担当者"],
    ["", "例会记录", "尽量", "写明", "责任担当者"],
    ["", "例会记录", "务必", "省略", "负责人和日期"],
    ["", "例会记录", "务必", "不写", "负责人"],
    ["", "例会记录", "务必", "写明", "两名负责人"],
    ["", "例会记录", "务必", "写明", "负责人或组长"],
    ["", "例会记录", "务必", "写明", "负责人仅限周末"],
    ["", "例会记录", "务必", "写明", "负责人名字"],
    ["", "例会记录", "务必", "写明", "负责人并盖章"],
    ["", "例会记录", "务必", "写明", "负责人3名"],
    ["", "例会记录", "务必", "写明", "负责人除外"],
  ])
    assert.deepEqual(await reviewedActions(choice({ slots: [old, b] }), request(old, b)), [], b.join(""));
  const proposal = choice({ slots: [old, fresh] });
  assert.deepEqual(
    await reviewedActions(proposal, request(old, fresh, [note("例会记录", "例会记录必须标明组长", "b")])),
    [],
  );
  assert.deepEqual(
    await reviewedActions(
      {
        ...proposal,
        message: { content: JSON.stringify({ actions: [action, { ...action, slots: [old, fresh] }] }) },
      },
      request(),
    ),
    [],
  );
  for (const op of ["ADD", "UPDATE", "IGNORE"])
    await assert.rejects(reviewedActions(choice({ op, slots: [old, fresh] }), request()));
  assert.equal(f.received.length, 0);
});
test("different pair counts cannot transfer decisions between candidates", async (t) => {
  const f = await fixture(t),
    p = request();
  const a = openPair(p.batch[0], p.catalog[0].note, p, null, [old, fresh]);
  f.score = (i) => (i === 4 ? [0.1, 1] : [1, 1]);
  const b = { pairs: a.pairs.slice(0, 2) };
  assert.deepEqual(await checkPairs([a, b, a]), [true, false, true]);
  assert.deepEqual(await checkPairs(Array(9).fill(a)), []);
  assert.equal(f.received.length, 1);
});
test("same-title independent scopes preserve strict bounds and cause no overwrite", () => {
  const verify = (title, prior, prompt, other) =>
    semanticActions(
      choice(),
      request(["", title, "", "", prior], ["", title, "", "", prompt], [note(title, title + other, "b")]),
    );
  assert.equal(verify("包裹", "必须低于六公斤", "务必少于6千克", "最好低于五公斤")[0]?.id, "a");
  for (const other of ["最好低于七公斤", "最好不超过五公斤", "尽量低于五斤", "必须低于五公斤"])
    assert.deepEqual(verify("包裹", "必须低于六公斤", "务必少于6千克", other), []);
  assert.equal(verify("部署", "前必须三人复核", "之前必须3人检查", "后必须两人检查")[0]?.id, "a");
  assert.equal(verify("晨练", "每次至少二十分钟", "每次最少20分钟", "每次至少二十分钟").length, 0);
  assert.deepEqual(
    semanticActions(
      choice(),
      request(["", "晨练", "", "", "每次至少二十分钟"], ["", "晨练", "", "", "至少20分钟"]),
    ),
    [],
  );
});

test("similar short fields require isolated confirmation even when the proposal omits slots", async (t) => {
  const f = await fixture(t);
  const a = ["", "海图", "必须", "标注", "航线"],
    b = ["", "海图", "务必", "标明", "航向"];
  f.score = (i) => (i === 2 ? [0.974, 0.991] : [1, 1]);
  for (const patch of [
    { slots: [a, b] },
    {},
    {
      slots: [
        ["", "海图", "必须", "", "标注航线"],
        ["", "海图", "务必", "", "标明航向"],
      ],
    },
  ]) {
    assert.deepEqual(await reviewedActions(choice(patch), request(a, b)), []);
    assert.deepEqual(f.received.at(-1).at(-1), ["航线", "航向"]);
  }
});

test("a mistaken add can be vetoed but never promoted to reinforcement", async (t) => {
  const f = await fixture(t);
  const proposal = {
    finish_reason: "stop",
    message: { content: JSON.stringify({ actions: [{ op: "ADD", refs: ["S1"] }] }) },
  };
  const a = ["", "会议记录", "必须", "保留", "原话"];
  const b = ["", "会谈笔录", "务必", "保存", "原句"];
  const status = {};
  assert.deepEqual(await reviewedActions(proposal, request(a, b), status), []);
  assert.equal(status.blockedAdds, 1);
  f.score = (i) => (i === 1 ? [0.13, 1] : [1, 1]);
  assert.equal((await reviewedActions(proposal, request(a, b)))[0].id, undefined);
  f.score = () => [1, 1];
  assert.equal((await reviewedActions(proposal, request(a, b.with(2, "尽量")))).length, 1);
  assert.equal(f.received.length, 2);
});

test("review headcounts select the requested phase in either order", async () => {
  const { memorySelection } = await import("../src/capabilities/memory-runtime.js");
  const before = note("上线", "上线前必须四人复核");
  const after = note("上线", "上线后必须两人检查", "b");
  for (const notes of [
    [before, after],
    [after, before],
  ]) {
    assert.equal(memorySelection(notes, "上线后几人复核").refs[0]?.id, "b");
    assert.equal(memorySelection(notes, "上线之前需要几人检查").refs[0]?.id, "a");
  }
  assert.deepEqual(memorySelection([before], "上线之后谁复核", new Map([["a", 1]])).refs, []);
});

test("P7.5 binds references to screened local spans, never model-authored text", async (t) => {
  const f = await fixture(t);
  const a = ["", "发言稿", "必须", "标注", "停顿"];
  const b = ["", "讲话文稿", "务必", "注明", "暂停处"];
  const plan = request(a, b, [{ ...note("资料", "资料必须提供目录", "b"), locked: true }]);
  const packet = JSON.parse(plan.body);
  assert.deepEqual(JSON.parse(packet.messages[1].content).spans, { M1: a, S1: b });
  const [result] = await reviewedActions(choice(), plan);
  assert.equal(result.content, a.join(""));
  assert.equal(result.id, "a");
  assert.deepEqual(result.explicitRuns, ["next"]);
  assert.deepEqual(f.received.at(-1).at(-1), ["停顿", "暂停处"]);
  f.score = (i) => (i === 2 ? [1, 0.4] : [1, 1]);
  assert.deepEqual(await reviewedActions(choice(), plan), []);
  await assert.rejects(reviewedActions(choice({ target: "M2" }), plan));
  await assert.rejects(reviewedActions(choice({ spans: { M1: b } }), plan));
  const flooded = request(
    a,
    b,
    Array.from({ length: 75 }, (_, i) => note("档案" + i, "档案必须提供档案清单", "b" + i)),
  );
  assert.ok(Buffer.byteLength(flooded.body) <= 5200);
  const input = JSON.parse(JSON.parse(flooded.body).messages[1].content);
  for (const ref of Object.keys(input.spans ?? {}))
    if (ref.startsWith("M")) assert.ok(flooded.catalog[Number(ref.slice(1)) - 1].full);
});

test("P7.5 wider and related subjects cannot reinforce even with perfect scores", async (t) => {
  const f = await fixture(t);
  const { termRelation } = await import("../src/capabilities/memory-spans.js");
  assert.equal(termRelation("写字台", "书桌"), "equivalent");
  assert.equal(termRelation("羊毛衫", "毛衣"), "broader");
  assert.equal(termRelation("桌子", "写字台"), "narrower");
  assert.equal(termRelation("购物单", "采购清单"), "related");
  assert.equal(termRelation("档案", "标签"), "unknown");
  for (const [x, y] of [
    ["羊毛衫", "毛衣"],
    ["毛衣", "羊毛衫"],
    ["购物单", "采购清单"],
    ["桌子", "写字台"],
  ]) {
    const a = ["", x, "必须", "标注", "单价"],
      b = ["", y, "务必", "注明", "单价"];
    assert.deepEqual(await reviewedActions(choice(), request(a, b)), []);
    assert.deepEqual(await reviewedActions(choice({ slots: [a, b] }), request(a, b)), []);
  }
  for (const [x, y] of [
    ["摘要", "提纲"],
    ["报检表", "报销表"],
  ]) {
    const a = ["", x, "必须", "注明", "主要结论"],
      b = ["", y, "务必", "标明", "主要结论"];
    assert.deepEqual(await reviewedActions(choice(), request(a, b)), []);
  }
  assert.equal(f.received.length, 0);
  const add = {
    finish_reason: "stop",
    message: { content: JSON.stringify({ actions: [{ op: "ADD", refs: ["S1"] }] }) },
  };
  const status = {};
  const plan = request(["", "羊毛衫", "只能", "", "手洗"], ["", "毛衣", "只允许", "", "用手清洗"]);
  assert.deepEqual(await reviewedActions(add, plan, status), []);
  assert.equal(status.blockedAdds, 1);
  f.score = () => [0, 1];
  assert.equal((await reviewedActions(add, plan))[0]?.content, "以后毛衣只允许用手清洗");
});

test("P7.5 a specific scope can coexist only with an explicit opposite, never a locked neighbour", async (t) => {
  await fixture(t);
  const a = ["线上", "讲座", "必须", "提供", "字幕"];
  const b = ["线上", "讲座", "务必", "配备", "字幕"];
  const prior = note("线上讲座", a.join(""));
  const other = note("线下讲座", "线下讲座必须提供讲义", "b");
  const run = (neighbour, parts = b) => {
    const inputs = semanticGroups(
      [{ prompt: "今后" + parts.join(""), created_at: new Date(0), run_id: "x" }],
      null,
    );
    const plan = semanticRequest("deepseek", "stub", inputs, [prior, neighbour]);
    return reviewedActions(choice(), plan);
  };
  assert.equal((await run(other))[0]?.id, "a");
  assert.deepEqual(await run({ ...other, locked: true }), []);
  assert.deepEqual(await run(other, b.with(0, "线下")), []);
  assert.deepEqual(await run(note("讲座", "讲座必须提供讲义", "b")), []);
  assert.deepEqual(await run(note("国内讲座", "国内讲座必须提供讲义", "b")), []);
  assert.deepEqual(await run(note("线下讲座", "线下讲座必须提供讲义和线上讲座字幕", "b")), []);
});

test("P7.5 exact quantity, frequency, modality and ordinal subject must survive aliases", () => {
  const check = (title, prior, next) =>
    semanticActions(choice(), request(["", title, "", "", prior], ["", next, "", "", ""]));
  assert.equal(check("慢跑", "每次至少三十分钟", "慢速跑单次不得少于半小时")[0]?.id, "a");
  for (const next of [
    "慢速跑至少半小时",
    "慢速跑单次不得少于31分钟",
    "慢速跑每次最多半小时",
    "慢跑每次少于半小时",
  ])
    assert.deepEqual(check("慢跑", "每次至少三十分钟", next), []);
  assert.equal(check("行号", "必须从零开始", "每行的序号务必以0起算")[0]?.id, "a");
  for (const next of ["每行的序号务必以1起算", "列号必须从零开始", "每行的序号尽量以0起算"])
    assert.deepEqual(check("行号", "必须从零开始", next), []);
});
