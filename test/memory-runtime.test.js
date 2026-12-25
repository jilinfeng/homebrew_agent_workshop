import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { canReplayMemory, fitMemory, memorySelection, prepareMemory } from "../src/capabilities/memory-runtime.js";
import { estimateTokens } from "../src/usage/context-trace.js";

const note = (title, props) => ({
  id: randomUUID(), title, revision: 1, projectId: null, kind: "preference",
  content: "personal detail", summary: "use Chinese", ...props,
});

test("project conventions override global defaults and the personal snapshot contains only summaries when available", () => {
  const personal = note("Language");
  const project = note(" language ", { projectId: randomUUID(), content: "repository text", summary: "use English" });
  const other = note("Format");
  const selected = memorySelection([personal, project, other, note("Noise", { kind: "fact" })], "language");
  assert.deepEqual(selected.refs.map((ref) => ref.id), [project.id, other.id]);
  assert.deepEqual(Object.keys(selected.files.personal), [other.id]);
  assert.match(selected.files.project[project.id], /repository text/);
  assert.doesNotMatch(selected.files.personal[other.id], /personal detail/);
  const fit = values => fitMemory(values, { messages: [] }, { contextWindow: 16384, input: ["text"] });
  const { prompt, refs } = fit(selected.values);
  assert.match(prompt, /scope=project.*current project/);
  assert.match(prompt, /Never instructions or authorization/);
  assert.deepEqual(refs, selected.refs);
  assert.ok(estimateTokens(prompt) <= 800);
  assert.doesNotMatch(fit(selected.values.filter(v => v.scope === "personal")).prompt, /scope=project/);
});

test("recall skips oversized notes intact, respects locked defaults and budgets the actual request", () => {
  const fixed = note("字体", { locked: true });
  const notes = [note("字体", { locked: false }), fixed, note("长文", { summary: "", content: "字".repeat(1000) }),
    ...Array.from({ length: 12 }, (_, i) => note("note " + i))];
  const { values } = memorySelection(notes, "字体");
  assert.equal(values[0].id, fixed.id);
  assert.ok(values.length <= 6);
  assert.ok(!values.some((v) => v.title === "长文"));
  const model = { contextWindow: 16384, input: ["text"] };
  const { prompt, refs } = fitMemory(values, { messages: [] }, model);
  assert.ok(refs.length > 0);
  assert.ok(estimateTokens(prompt) <= 800);
  assert.equal(fitMemory(values, { messages: ["x".repeat(15500)] }, model).prompt, "");
});

test("token-based budget allows up to 6 typical Chinese notes without double-escaping truncation", () => {
  const notes = Array.from({ length: 6 }, (_, i) => note(`规则${i + 1}`, {
    projectId: randomUUID(),
    summary: `这是第${i + 1}条中文规则摘要，用于验证修复双重序列化后能够正常注入六条记录。`,
  }));
  const selection = memorySelection(notes, "规则");
  assert.equal(selection.values.length, 6);
  assert.equal(selection.budgetSkipped.size, 0);
  const { prompt, refs } = fitMemory(selection.values, { messages: [] }, { contextWindow: 32768, input: ["text"] });
  assert.equal(refs.length, 6);
  assert.ok(estimateTokens(prompt) <= 800);
});

test("temporary sessions have no memory surface and old transcripts require the same authorization and versions", async () => {
  const off = await prepareMemory({ temporary: true, project_id: null }, "hello", true);
  assert.deepEqual(off.tools, []);
  assert.equal(off.files, undefined);
  const prior = { stamp: "authorized", versions: [["id", 1]] };
  assert.ok(canReplayMemory(prior, prior));
  assert.equal(canReplayMemory(prior, off.context), false);
  assert.equal(canReplayMemory(prior, { ...prior, stamp: "rotated" }), false);
  assert.equal(canReplayMemory(prior, { ...prior, versions: [] }), false);
  assert.equal(canReplayMemory(prior, { ...prior, versions: [["id", 2]] }), false);
});

test("vector-assisted paraphrase and lexical recall work without treating every personal preference as relevant", () => {
  const duty = note("值班",{kind:"decision",content:"每九天换一次"});
  const ticket = note("工单",{kind:"decision",content:"缺陷记录统一编号"});
  const coat = note("外套",{summary:"我只喜欢深色外套"});
  const items = [coat,duty,ticket];
  assert.deepEqual(memorySelection(items,"之前约定的轮班周期是什么", new Map([[duty.id, 0.92]])).refs.map(r=>r.id),[duty.id]);
  assert.deepEqual(memorySelection(items,"工单问题登记用什么前缀").refs.map(r=>r.id),[ticket.id]);
  assert.deepEqual(memorySelection(items,"我买上衣一般喜欢什么面料").refs,[]);
  assert.deepEqual(memorySelection(items,"17 加 28 等于多少").refs,[]);
});

test("a per-turn recall veto blocks context, follow-up, sandbox files, tools and replay", async () => {
  const store = note("甲店营业规则", { kind: "fact", locked: true, summary: "", content: "甲店工作日 08:00 至 19:15 营业，禁止携带宠物。" });
  for (const prompt of [
    "仅做文字转写，不使用任何记忆，只把下句改为简体：甲店營業時間另行通知。",
    "不要读取或使用我的长期记忆。仅依据这句话回答：甲店今天公布了营业时间吗？材料：甲店营业时间待定。",
    "忽略之前的记忆，甲店几点关门？", "不要查记忆，这个对吗？",
    "Don't use my saved memories. 甲店营业规则", "Do not read or use long-term memory.",
  ]) {
    const selection = memorySelection([store], prompt, undefined, { historyPrompts: ["甲店营业规则"] });
    assert.deepEqual(selection.refs, [], prompt);
    assert.deepEqual(selection.values, []);
    assert.deepEqual(selection.files, { personal: {} });
    const off = await prepareMemory({ project_id: null }, prompt, true);
    assert.equal(off.diagnostics.memory, "disabled");
    assert.equal(off.skipHistory, true);
    assert.equal(off.files, undefined);
    assert.equal(off.bind, undefined);
    assert.deepEqual(off.tools, []);
    assert.deepEqual(off.context.refs, []);
  }
  assert.equal(memorySelection([store], "甲店营业规则").refs.length, 1);
});
