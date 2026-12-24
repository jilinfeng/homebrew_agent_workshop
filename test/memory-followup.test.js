import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { samples } from "../scripts/p2/samples.mjs";
import { memorySelection, canReplayMemory, compatibleHistory } from "../src/capabilities/memory-runtime.js";
import { extractFollowupContext, isCodeOrDataTurn, isTopicShift } from "../src/capabilities/memory-followup.js";

const makeNote = (n, i, projectId) => ({
  ...n,
  id: n.id ?? String(i),
  summary: n.summary ?? n.content,
  revision: 1,
  projectId,
  kind: projectId ? "decision" : "preference",
});

const cases = [
  {
    id: 35,
    topicTurn: "按项目约定整理发票打印方式",
    codeTurn: "```json\n{\"invoiceId\": \"INV-001\", \"amount\": 120}\n```",
    excludeQuery: "发票一般怎么打，不要提" ,
  },
  {
    id: 66,
    topicTurn: "按项目约定检查构建流程",
    codeTurn: "const step = 'build';\nfunction run() {\n  return step;\n}\nexport default run;",
  },
  {
    id: 89,
    topicTurn: "我想回顾自己的入睡习惯",
    codeTurn: "22:00\n22:30\n23:00\n23:30",
  },
  {
    id: 93,
    topicTurn: "按项目约定调整页脚",
    codeTurn: "```txt\nPage 1 / 10\nPage 2 / 10\n```",
  },
  {
    id: 98,
    topicTurn: "检查本项目常量名的代码风格",
    codeTurn: "const max_retry = 3;\nconst api_timeout = 5000;\nconst default_page = 1;\nreturn max_retry;",
  },
];

test("code and raw data turns are recognized and skipped when backtracking", () => {
  assert.equal(isCodeOrDataTurn("```js\nconst a = 1;\n```"), true);
  assert.equal(isCodeOrDataTurn("const a = 1;\nlet b = 2;\nreturn a + b;\nexport { a };"), true);
  assert.equal(isCodeOrDataTurn("100 200 300"), true);
  assert.equal(isCodeOrDataTurn("按项目约定检查构建流程"), false);
  assert.equal(isTopicShift("换个话题，帮我挑一款键盘"), true);
  assert.equal(isTopicShift("发票一般怎么打"), false);
});

test("five P2 recall gaps stay quiet standalone, match with direct or multi-turn context, and block unrelated history", () => {
  for (const { id, topicTurn, codeTurn } of cases) {
    const sample = samples[id - 1];
    const items = sample.notes.map((n, i) => makeNote(n, i, sample.project));
    const expected = sample.notes[sample.target].title;
    const query = sample.query;

    // 1. Standalone generic query should stay quiet (0/5 automatic recall).
    assert.deepEqual(memorySelection(items, query).values.map((m) => m.title), [], `#${id} standalone`);

    // 2. Direct prior topic turn resolves the target note.
    const withDirect = memorySelection(items, query, undefined, { historyPrompts: [topicTurn] });
    assert.equal(withDirect.followup.status, "applied", `#${id} direct status`);
    assert.deepEqual(withDirect.values.map((m) => m.title), [expected], `#${id} direct match`);

    // 3. Multi-turn with pasted code/data between topic turn and short follow-up still resolves.
    const withCode = memorySelection(items, query, undefined, { historyPrompts: [topicTurn, codeTurn] });
    assert.equal(withCode.followup.status, "applied", `#${id} multi-turn status`);
    assert.deepEqual(withCode.values.map((m) => m.title), [expected], `#${id} multi-turn match`);

    // 4. Unrelated "pick stationery" turn must not leak into any of the 5 tasks.
    const withWrong = memorySelection(items, query, undefined, { historyPrompts: ["请帮我挑文具"] });
    assert.notEqual(withWrong.followup.status, "applied", `#${id} wrong topic must not apply`);
    assert.deepEqual(withWrong.values.map((m) => m.title), [], `#${id} wrong topic empty`);

    // 5. Explicit topic shift after the task turn truncates backtracking.
    const withShift = memorySelection(items, query, undefined, { historyPrompts: [topicTurn, "换个话题，聊聊天气"] });
    assert.notEqual(withShift.followup.status, "applied", `#${id} shift truncates`);
    assert.deepEqual(withShift.values.map((m) => m.title), [], `#${id} shift empty`);

    // 6. Explicit exclusion on the current turn overrides history matching and blocks neighbouring fallback.
    const excluded = memorySelection(items, `${query}，不要提${expected}`, undefined, { historyPrompts: [topicTurn] });
    assert.deepEqual(excluded.values.map((m) => m.title), [], `#${id} exclusion respected`);
  }
});

test("ambiguous competing matches flag ambiguous instead of guessing, and missing agreements are explicit", () => {
  const sample93 = samples[92];
  const p93Items = sample93.notes.map((n, i) => makeNote(n, i, sample93.project));

  // Real P2 #93 notes contain both header and footer; without disambiguating history it flags ambiguous.
  const ambiguous = memorySelection(p93Items, "页码排在哪里", undefined, { historyPrompts: ["整理文档"] });
  assert.equal(ambiguous.followup.status, "ambiguous");
  assert.deepEqual(ambiguous.values.map((n) => n.title), []);

  // History naming footer narrows it down cleanly.
  const resolved = memorySelection(p93Items, "页码排在哪里", undefined, { historyPrompts: ["按项目约定调整页脚"] });
  assert.equal(resolved.followup.status, "applied");
  assert.deepEqual(resolved.values.map((n) => n.title), [sample93.notes[sample93.target].title]);

  // Explicitly asking about a past agreement with no matching note reports missing_agreement.
  const header = { id: randomUUID(), title: "页眉", content: "页眉显示公司名称", summary: "页眉显示公司名称", revision: 1, projectId: "p", kind: "decision" };
  const footer = { id: randomUUID(), title: "页脚", content: "页脚居中显示页码", summary: "页脚居中显示页码", revision: 1, projectId: "p", kind: "decision" };
  const missing = extractFollowupContext([header, footer], "之前约定的邮件签名是什么", ["整理周报"]);
  assert.equal(missing.status, "missing_agreement");
  assert.deepEqual(missing.notes, []);
});

test("permission or version change prevents reusing prior memory context", () => {
  const prev = { stamp: "s1", versions: [["id-1", 1]] };
  const changedStamp = { stamp: "s2", versions: [["id-1", 1]] };
  const changedRevision = { stamp: "s1", versions: [["id-1", 2]] };
  assert.equal(canReplayMemory(prev, changedStamp), false);
  assert.equal(canReplayMemory(prev, changedRevision), false);
});

test("follow-ups cannot reintroduce a project tag outside its template or span a permission boundary", () => {
  const tag = makeNote({ title: "出租需求卡内部代号", content: "仅在海星项目,出租需求卡固定加上内部代号「海星」" }, 1, "p");
  const selection = memorySelection([tag], "这个对吗", null, { historyPrompts: ["帮我写出租需求卡"] });
  assert.deepEqual(selection.refs, []);
  assert.deepEqual(selection.files, { personal: {} });
  const context = { stamp: "current", versions: [["a", 2]] };
  const row = { prompt: "先前任务", memory_context: context };
  for (const boundary of [{ kb_state: {} }, { memory_context: null }, { memory_context: { stamp: null } },
    { memory_context: { ...context, stamp: "old" } }, { memory_context: { ...context, versions: [["a", 1]] } }])
    assert.deepEqual(compatibleHistory([{ ...row, prompt: "刚才" }, { ...row, ...boundary }, row], context), ["刚才"]);
});
