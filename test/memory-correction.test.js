import test from "node:test";
import assert from "node:assert/strict";
import { semanticActions, semanticGroups, semanticRequest, signalFor } from "../src/capabilities/memory-semantic.js";
import { memorySelection } from "../src/capabilities/memory-runtime.js";

const old = { id: "original", revision: 3, sourceRun: "seed", kind: "preference",
  title: "我的购房筛选结果", content: "我的购房筛选结果默认用表格" };
const change = "以后我的购房筛选结果改用分点列表，不再用表格。";
function propose(prompt, notes = [old], op = "UPDATE", diagnostics = {}) {
  const rows = [prompt].flat().map((prompt,i) => ({ prompt, run_id: "run" + i, session_id: i, created_at: new Date(i) }));
  const plan = semanticRequest("qwen", "test", semanticGroups(rows, null), notes);
  if (!plan?.batch.length) return [];
  const actions = plan.batch.map((_,i) => ({ refs: ["S" + (i + 1)], op: i ? "IGNORE" : op,
    ...(!i && op !== "ADD" ? { target: "M1" } : {}) }));
  return semanticActions({ finish_reason: "stop", message: { content: JSON.stringify({ actions }) } }, plan, diagnostics);
}

test("format correction keeps the legacy identity, replaces evidence and can itself be superseded", () => {
  const [next] = propose(change);
  assert.equal(next.id, old.id);
  assert.equal(next.revision, old.revision);
  assert.equal(next.title, old.title);
  assert.equal(next.content, "以后我的购房筛选结果改用分点列表,不再用表格");
  assert.deepEqual(next.explicitRuns, ["run0"]);
  assert.deepEqual(memorySelection([old], change).refs, []);
  assert.equal(memorySelection([next], "整理购房筛选结果。山屋一室，海屋两室，均符合要求。").values[0].text, next.content);
  const current = { ...next, sourceRun: "run0", revision: 4 };
  assert.equal(propose("今后购房筛选结果再改回表格，不再用分点列表。", [current])[0].revision, 4);
  assert.deepEqual(propose("今后购房筛选结果改成列表，不再用表格。", [current]), []);
});

test("whole format assignments recognize list styles without relaxing project or temporary boundaries", () => {
  for (const text of ["今后我的购房筛选结果改为列表，不再用表格。", "以后我的购房筛选结果请改成项目符号列表。",
    "以后购房筛选结果改用分点列表。", "以后我的购房筛选结果改用列表。", "今后，我的购房筛选结果改用项目符号列表。"]) {
    assert.equal(propose(text)[0]?.id, old.id, text);
  }
  const [seed] = propose("我的租房筛选结果默认使用表格。", [], "ADD");
  assert.equal(propose("今后租房筛选结果改用列表", [{ ...old, ...seed, id: "rent" }])[0]?.id, "rent");
  assert.equal(signalFor("以后项目筛选结果改用项目符号列表", null), undefined);
  for (const text of ["这次我的购房筛选结果改用分点列表", "以后我的购房筛选结果改用列表，不再用JSON",
    "以后我的购房筛选结果改用列表，除非有特别说明", "以后我的租房筛选结果改用分点列表，不再用表格",
    "以后我的购房筛选结果改用表格", "我的购房筛选结果改用列表", "以后我的购房筛选结果默认用列表",
    "以后我的购房筛选结果改为图片，不再用表格"]) {
    assert.deepEqual(propose(text), [], text);
    assert.deepEqual(propose(text, [old], "ADD"), [], text);
  }
});

test("a correction cannot be added, reinforced, redirected or applied to ambiguous targets", () => {
  assert.deepEqual(propose(change, [], "ADD"), []);
  assert.deepEqual(propose(change, [old], "ADD"), []);
  assert.deepEqual(propose(change, [old], "REINFORCE"), []);
  assert.deepEqual(propose("购房筛选结果默认用列表", [old], "ADD"), []);
  assert.deepEqual(propose(change, [{ ...old, title: "租房筛选结果" }]), []);
  assert.deepEqual(propose(change, [{ ...old, kind: "fact" }]), []);
  assert.deepEqual(propose(change, [{ ...old, content: "仅周末我的购房筛选结果默认用表格" }]), []);
  const diagnostics = { reasons: new Set() };
  assert.deepEqual(propose(change, [old, { ...old, id: "other", title: "购房筛选结果", locked: true }], "UPDATE", diagnostics), []);
  assert.ok(diagnostics.reasons.has("ambiguousTarget"));
  assert.throws(() => propose(change, [{ ...old, locked: true }]), /Invalid semantic/);
  assert.deepEqual(propose([change, "今后购房筛选结果改用JSON"]), []);
});
