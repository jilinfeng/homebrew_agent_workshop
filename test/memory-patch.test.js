import assert from "node:assert/strict";
import test from "node:test";
import { applyMemoryPatch } from "../src/capabilities/memory-patch.js";
import { classifyOverride, memorySelection } from "../src/capabilities/memory-runtime.js";
import { hasDurableUpdateIntent, memoryIntent } from "../src/capabilities/memory-intent.js";

const storeA = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 2,
  projectId: "proj-1",
  kind: "fact",
  title: "甲店营业规则",
  summary: "甲店工作日 08:00 至 18:00 营业，禁止携带宠物。",
  content: "甲店工作日 08:00 至 18:00 营业，禁止携带宠物。",
  locked: false,
};

test("applyMemoryPatch updates only the unique fragment and preserves all unchanged conditions", () => {
  const patched = applyMemoryPatch(storeA, {
    oldText: "08:00",
    newText: "09:00",
  });
  assert.equal(patched.content, "甲店工作日 09:00 至 18:00 营业，禁止携带宠物。");
  assert.equal(patched.summary, "甲店工作日 09:00 至 18:00 营业，禁止携带宠物。");
  assert.equal(patched.locked, true);
  assert.equal(patched.title, storeA.title);
  assert.equal(patched.kind, storeA.kind);
});

test("applyMemoryPatch rejects missing, duplicate, multi-subject, scope-conflict, unit-conflict and stale-summary patches", () => {
  assert.throws(() => applyMemoryPatch(storeA, { oldText: "07:00", newText: "09:00" }), /memoryPatchNotFound/);

  const duplicated = { ...storeA, content: "08:00 开门，08:00 打卡", summary: "08:00 开门" };
  assert.throws(() => applyMemoryPatch(duplicated, { oldText: "08:00", newText: "09:00" }), /memoryPatchAmbiguous/);

  const multi = { ...storeA, content: "甲店：08:00 开门\n乙店：09:00 开门", summary: "" };
  assert.throws(() => applyMemoryPatch(multi, { oldText: "甲店：08:00 开门\n乙店：09:00 开门", newText: "甲店：10:00 开门" }), /memoryPatchMultiSubject/);

  assert.throws(() => applyMemoryPatch(storeA, { oldText: "工作日 08:00", newText: "周末 09:00" }), /memoryPatchScopeConflict/);
  assert.throws(() => applyMemoryPatch(storeA, { oldText: "08:00", newText: "9公斤" }), /memoryPatchUnitConflict/);

  const mismatchedSummary = { ...storeA, summary: "甲店 08:00 开门", content: "甲店工作日开门 08:00 至 18:00，禁止携带宠物。" };
  assert.throws(() => applyMemoryPatch(mismatchedSummary, { oldText: "开门 08:00", newText: "开门 09:00" }), /memoryPatchSummaryMismatch/);

  assert.throws(() => applyMemoryPatch(storeA, { oldText: "08:00", newText: "08:00" }), /invalidMemory/);
  assert.throws(() => applyMemoryPatch(storeA, { oldText: "", newText: "09:00" }), /invalidMemory/);
});

test("table 6 intent and override classification distinguish temporary, partial, durable and opt-out requests", () => {
  // 1. One-time partial change keeps unchanged conditions while refusing permanent save.
  assert.equal(classifyOverride("今天甲店改为九点开门，其余不变", true, false), "partial");
  assert.equal(classifyOverride("甲店改为九点，只交付今天的通知", true, false), "none");
  assert.equal(hasDurableUpdateIntent("今天甲店改为九点开门，其余不变"), false);
  assert.equal(hasDurableUpdateIntent("甲店改为九点，只交付今天的通知"), false);

  // 2. Existing full single-turn override stays full.
  assert.equal(classifyOverride("这次只报总来访，今天共七组，有效五组。", true, false), "full");
  assert.equal(classifyOverride("这次改为表格输出", true, false), "full");

  // 3. Durable partial update on composite note routes to human diff confirmation.
  assert.equal(classifyOverride("以后甲店九点开门，其余不变", true, false), "none");
  assert.equal(memoryIntent("以后甲店九点开门，其余不变"), "automatic");
  assert.equal(hasDurableUpdateIntent("以后甲店九点开门，其余不变"), true);

  // 4. Opt-out wins over remember wording.
  assert.equal(memoryIntent("记住甲店的时间。不要保存这轮内容"), "skip");
  assert.equal(hasDurableUpdateIntent("记住甲店的时间。不要保存这轮内容"), false);

  // 5. Partial override selection keeps store A unchanged rules and excludes store B.
  const storeB = { ...storeA, id: "22222222-2222-4222-8222-222222222222", title: "乙店营业规则", content: "乙店每日营业、允许宠物、电话报名。", summary: "乙店每日营业、允许宠物、电话报名。" };
  const selected = memorySelection([storeA, storeB], "今天甲店改为九点开门，其余不变，不要提乙店营业规则");
  assert.deepEqual(selected.values.map((m) => m.title), ["甲店营业规则"]);
});

test("patch text is literal, unique and cannot change unrelated metadata", () => {
  const change = { oldText: "08:00", newText: "$&$'" };
  assert.equal(applyMemoryPatch(storeA, change).content, "甲店工作日 $&$' 至 18:00 营业，禁止携带宠物。");
  assert.throws(() => applyMemoryPatch({ ...storeA, content: "aaa" }, { oldText: "aa", newText: "b" }), /Ambiguous/);
  for (const extra of [{ title: "乙店" }, { kind: "decision" }, { summary: storeA.summary }])
    assert.throws(() => applyMemoryPatch(storeA, { ...change, ...extra }), /invalidMemory|SummaryMismatch/);
});
