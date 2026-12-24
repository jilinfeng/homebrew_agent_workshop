import assert from "node:assert/strict";
import test from "node:test";
import { prepareBasic } from "../src/capabilities/memory-organizer.js";
import { memorySelection } from "../src/capabilities/memory-runtime.js";
import { memoryTopic } from "../src/capabilities/memory.js";
import { holdout as first } from "../scripts/p2/p45.mjs";
import { holdout as second } from "../scripts/p6-memory/p65.mjs";
import quality from "../scripts/evaluations/quality-v1.json" with { type: "json" };
import { task } from "../scripts/w8/cases.mjs";

const titles = (notes, query, scores) => memorySelection(notes, query, scores).values.map(m => m.title);

test("complete corrections suppress the prior value only for this request, even with a strong vector", () => {
  const updates = [...first, ...second].filter(s => s.group === "UPDATE");
  assert.equal(updates.length, 20);
  for (const { notes, target, project, prompts, query } of updates) {
    const items = notes.map((n, id) => ({
      ...n, id: String(id), revision: 1, projectId: project, kind: project ? "decision" : "preference",
    }));
    const old = items[target];
    assert.deepEqual(titles(items, prompts[0], new Map([[old.id, 1]])), [], prompts[0]);
    assert.deepEqual(titles(items, query), [old.title]);
  }
});

test("W03 keeps unchanged conditions and excludes only a complete named subject", () => {
  const stores = task("W03");
  const notes = stores.inputs["stores.txt"].trim().split("\n").map(content => ({
    title: content.split(" ")[0], content, id: content[0], kind: "fact", projectId: "project", revision: 1,
  }));
  const selection = memorySelection(notes, stores.turns[1], new Map([["乙", 1]]));
  assert.deepEqual(selection.values.map(n => n.text), [notes[0].content]);
  assert.deepEqual(Object.keys(selection.files.project), ["甲"]);
  assert.deepEqual(titles(notes, "汇总乙店的规则，不要提乙店附近的停车场。"), ["乙店"]);
  assert.deepEqual(titles(notes, "比较甲店和乙店的规则。").sort(), ["乙店", "甲店"]);
});

test("H02 and H03 with seeded exhibit notes test retrieval only", () => {
  const turns = id => quality.holdout.find(row => row[0] === id)[2];
  const [intro, question] = turns("H02");
  const notes = intro.split("。").filter(Boolean).map(content => ({
    title: content.slice(0, 4), content, id: content[0], kind: "fact", projectId: "project", revision: 1,
  }));
  assert.deepEqual(titles(notes, question), ["A 展品"]);
  assert.deepEqual(titles(notes, turns("H03")[0]), []);
});

test("basic correction needs an unambiguous editable field, matching units and safe evidence", async () => {
  const old = { id: "a", sourceRun: "seed", revision: 1, kind: "preference", title: "泡茶计时", content: "泡茶计时用2分钟" };
  const prompt = "今后泡茶计时改为3分钟";
  const plan = (notes, prompts = [prompt], blocks = new Map(), project = null) =>
    prepareBasic({ query: async () => {} }, project,
      prompts.map((prompt, i) => ({ prompt, run_id: String(i), created_at: new Date(i) })),
      notes, blocks, assert.fail, "qwen", { id: "stub" });
  const result = await plan([old]);
  assert.equal(result.batch[0].id, old.id);
  assert.ok(!result.body.includes(old.content));
  for (const notes of [[], [old, { ...old, id: "b" }], ...[
    { locked: true }, { sourceRun: null }, { expired: true }, { stage: "archived" },
    { kind: "fact" }, { content: "泡茶计时用2分钟，绿茶除外" },
  ].map(change => [{ ...old, ...change }])]) assert.equal(await plan(notes), undefined);
  for (const text of ["这次泡茶计时改为3分钟", "今后泡茶计时改为蓝色", "今后泡茶计时改为300分钟",
    "今后泡茶计时改为至少3分钟", "今后泡茶计时改为3分钟吗", "今后泡茶计时改为3分钟，密码是abc"])
    assert.equal(await plan([old], [text]), undefined);
  assert.equal(await plan([old], [prompt, "以后泡茶计时改为4分钟"]), undefined);
  assert.equal(await plan([old], [prompt], new Map([[memoryTopic(null, old.title), { permanent: true }]])), undefined);
  const rule = { ...old, title: "归档格式", kind: "decision", projectId: "p", content: "归档格式用CSV，财务除外" };
  assert.equal(await plan([rule], ["今后归档格式改为JSON"], new Map(), "p"), undefined);
});
