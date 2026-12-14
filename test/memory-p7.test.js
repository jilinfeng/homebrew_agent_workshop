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
    null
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
  assert.match(JSON.parse(p.body).messages[0].content, /slots/);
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
  assert.doesNotMatch(JSON.parse(request().body).messages[0].content, /slots/);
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
    []
  );
  assert.deepEqual(
    await reviewedActions(
      {
        ...proposal,
        message: { content: JSON.stringify({ actions: [action, { ...action, slots: [old, fresh] }] }) },
      },
      request()
    ),
    []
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
      request(["", title, "", "", prior], ["", title, "", "", prompt], [note(title, title + other, "b")])
    );
  assert.equal(verify("包裹", "必须低于六公斤", "务必少于6千克", "最好低于五公斤")[0]?.id, "a");
  for (const other of ["最好低于七公斤", "最好不超过五公斤", "尽量低于五斤", "必须低于五公斤"])
    assert.deepEqual(verify("包裹", "必须低于六公斤", "务必少于6千克", other), []);
  assert.equal(verify("部署", "前必须三人复核", "之前必须3人检查", "后必须两人检查")[0]?.id, "a");
  assert.equal(verify("晨练", "每次至少二十分钟", "每次最少20分钟", "每次至少二十分钟").length, 0);
  assert.deepEqual(
    semanticActions(
      choice(),
      request(["", "晨练", "", "", "每次至少二十分钟"], ["", "晨练", "", "", "至少20分钟"])
    ),
    []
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
