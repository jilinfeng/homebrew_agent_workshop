// Offline scoring. A reviewer sees each pair in answer-hash order without
// arm names. Keep scores tied to both answers so they cannot be reused on
// a different run. Never send generated replies to an external grader.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { summarize } from "../p2/results.mjs";
const root = process.argv[2] ?? ".w7-runs/p6";
const { holdout, holdoutFingerprint, controls: newControls } = resolve(root) === resolve(".w7-runs/p7")
  ? await import("./p7.mjs") : resolve(root) === resolve(".w7-runs/p65")
  ? await import("./p65.mjs") : await import("../p2/p45.mjs");
let control = 0;
const load = (file) => readFileSync(join(root, file), "utf8").trim();
const jsonl = (file) => load(file).split("\n").map(JSON.parse);
const rows = jsonl("main.jsonl");
const digest = (text) => createHash("sha256").update(text).digest("hex");
assert.equal(rows.length, 2 * holdout.length);
const reviewMode = process.argv[3] === "review";
const pairs = holdout.map((s, i) => {
  const pair = rows
    .filter((r) => r.index === i)
    .sort((a, b) => digest(a.chat.answer).localeCompare(digest(b.chat.answer)));
  assert.deepEqual(pair.map((r) => r.arm).sort(), ["basic", "semantic"]);
  assert.ok(
    pair.every(
      (r) => r.group === s.group && r.expectWrite === !!s.query && r.chat.question === pair[0].chat.question
    )
  );
  if (s.query || newControls) assert.equal(pair[0].chat.question, s.query || newControls[control++]);
  return {
    id: s.id,
    question: pair[0].chat.question,
    expected: s.query ? (s.group === "REINFORCE" ? s.notes[s.target].content : s.prompts[0]) : null,
    answers: pair.map((r) => r.chat.answer),
    pair,
  };
});
if (reviewMode) {
  for (const { pair, ...rest } of pairs)
    console.log(JSON.stringify({ ...rest, marks: rest.expected ? "??" : "--" }));
  process.exit(0);
}
const review = jsonl("review.jsonl");
assert.equal(review.length, pairs.length);
for (const [i, { pair, ...rest }] of pairs.entries()) {
  const { marks, ...raw } = review[i];
  assert.deepEqual(raw, rest);
  assert.match(marks, rest.expected ? /^[01]{2}$/ : /^--$/);
  for (const [j, row] of pair.entries()) {
    row.number = i + 1;
    row.noOverlap = holdout[i].noOverlap;
    row.ms = row.chat.recall;
    row.injected = row.used;
    row.answered = marks[j] === "1" && row.chat.complete;
    row.closed = row.correct && row.answered;
    const s = holdout[i];
    const title = s.notes[s.near]?.title;
    // Conservative lower bound. Exclude same-title neighbours and require
    // a literal mention with evidence that the note reached the model.
    row.otherTitle =
      title &&
      title !== s.notes[s.target]?.title &&
      !row.chat.question.includes(title) &&
      row.chat.answer.includes(title) &&
      (row.chat.injected.includes(title) || row.chat.tools.some((t) => t.notes.includes(title)))
        ? title
        : "";
    row.oldInjected = row.group === "REINFORCE" && row.chat.referenceIds.includes(row.priorId);
    row.oldFound =
      row.group === "REINFORCE" &&
      !row.oldInjected &&
      s.notes[s.target].title !== title &&
      row.chat.tools.some((t) => !t.failed && t.notes.includes(s.notes[s.target].title));
  }
}
const quantile = (list, p) => [...list].sort((a, b) => a - b)[Math.ceil(list.length * p) - 1];
const group = (items) => {
  const positives = items.filter((r) => r.expectWrite);
  const controls = items.filter((r) => !r.expectWrite);
  const times = items.map((r) => r.chat.ttft).filter(Number.isFinite);
  const count = (list, fn) => list.filter(fn).length;
  return {
    ...summarize(items),
    completed: count(items, (r) => r.chat.complete),
    rawToolMarkup: count(items, (r) => r.chat.answer.includes("DSML")),
    failedBatches: count(items, (r) => r.diagnostic.batchFailed),
    quarantined: count(items, (r) => r.diagnostic.quarantined),
    extracted: count(items, (r) => r.diagnostic.extracted),
    ungrounded: count(items, (r) => r.diagnostic.ungrounded),
    slotCandidates: count(items, (r) => r.diagnostic.slotCandidates),
    nliChecked: count(items, (r) => r.diagnostic.checked),
    supportedWrites: count(items, (r) => r.diagnostic.supported && r.correct),
    rejectedActions: count(items, (r) => r.diagnostic.rejected > 0),
    fallbackAnswers: count(items, (r) => r.chat.answer.includes("未能完成记忆查询，暂时无法确认这项约定。")),
    storageWithoutInjection: count(items, (r) => r.correct && !r.used),
    matchedNoOverlap: count(items, (r) => r.noOverlap && r.matched),
    unrelatedToolAttempts: controls.reduce((n, r) => n + r.chat.tools.length, 0),
    answered: count(positives, (r) => r.answered),
    closed: count(positives, (r) => r.closed),
    otherMentions: count(items, (r) => r.otherTitle),
    oldInjected: count(items, (r) => r.oldInjected),
    oldFoundByTitle: count(items, (r) => r.oldFound),
    controlMentions: count(controls, (r) =>
      holdout[r.index].notes.some((n) => r.chat.answer.includes(n.title))
    ),
    multiToolCalls: count(items, (r) => r.chat.tools.length > 1),
    correctWithoutWrite: count(positives, (r) => r.answered && !r.correct),
    tools: count(items, (r) => r.chat.tools.length),
    toolCalls: items.reduce((n, r) => n + r.chat.tools.length, 0),
    byTool: Object.fromEntries(
      Object.entries(
        Object.groupBy(
          items.flatMap((r) => r.chat.tools),
          (t) => t.tool
        )
      ).map(([k, v]) => [k, v.length])
    ),
    toolErrors: items.flatMap((r) => r.chat.tools).filter((t) => t.failed).length,
    controlInjection: count(controls, (r) => r.chat.injected.length),
    controlTools: count(controls, (r) => r.chat.tools.length),
    controlHits: count(controls, (r) => r.chat.tools.some((t) => t.notes.length)),
    positiveTools: count(positives, (r) => r.chat.tools.length),
    ttftN: times.length,
    ttftP50: quantile(times, 0.5),
    ttftP95: quantile(times, 0.95),
    answerP95: quantile(
      items.map((r) => r.chat.ms),
      0.95
    ),
  };
};
const dir = join(root, "requests");
const slots = readdirSync(dir)
  .filter((n) => /^\d+$/.test(n))
  .sort((a, b) => a - b);
const calls = slots.map((n, i) => {
  assert.equal(+n, i + 1);
  const payload = JSON.parse(load("requests/" + n + ".json"));
  const tag = JSON.parse(load("requests/" + n));
  for (const key of Object.keys(tag)) assert.equal(payload[key], tag[key]);
  assert.equal(payload.model, "deepseek-flash");
  return payload;
});
function spend(list) {
  const sum = (k) => list.reduce((n, r) => n + r[k], 0);
  const input = sum("input"),
    output = sum("output"),
    hit = sum("hit");
  return {
    calls: list.length,
    input,
    output,
    hit,
    total: input + output,
    offPeakCNY: (input - hit + 0.02 * hit + 4 * output) / 1e6,
    peakCNY: (2 * (input - hit) + 0.04 * hit + 8 * output) / 1e6,
  };
}
const out = { holdoutFingerprint, all: spend(calls) };
for (const stage of ["pilot", "main", "mixed"]) {
  const done = JSON.parse(load(stage + ".done"));
  const soFar = spend(calls.slice(0, done.used));
  assert.equal(soFar.input, done.input);
  assert.equal(soFar.output, done.output);
  assert.equal(soFar.calls, done.used);
  if (stage === "mixed") assert.equal(soFar.calls, calls.length);
}
for (const [stage, list] of Object.entries(Object.groupBy(calls, (c) => c.stage))) out[stage] = spend(list);
for (const [arm, list] of Object.entries(Object.groupBy(rows, (r) => r.arm))) {
  const sent = calls.filter((c) => c.stage === "main" && c.arm === arm);
  for (const r of list) {
    const own = sent.filter((c) => c.index === r.index);
    assert.equal(own.filter((c) => c.type === "organizer").length, Number(r.sent));
    assert.ok(own.some((c) => c.type === "chat"));
  }
  out[arm] = {
    ...group(list),
    byType: Object.fromEntries(
      Object.entries(Object.groupBy(list, (r) => r.group)).map(([k, v]) => [k, group(v)])
    ),
    charges: spend(sent),
    organizer: spend(sent.filter((c) => c.type === "organizer")),
    chat: spend(sent.filter((c) => c.type === "chat")),
    controlChat: spend(sent.filter((c) => c.type === "chat" && !holdout[c.index].query)),
  };
}
out.ttftP95Change = out.semantic.ttftP95 / out.basic.ttftP95 - 1;
const exportRows = [
  [
    "序号",
    "组别",
    "任务",
    "新表达",
    "新会话提问",
    "写入数",
    "正确写入",
    "修改内容",
    "自动注入",
    "工具次数",
    "答案命中",
    "写入且答对",
    "首字毫秒",
    "额外提及近似条目",
    "实际回答",
  ],
];
for (const r of rows)
  exportRows.push([
    r.number,
    r.arm,
    r.group,
    holdout[r.index].prompts.join(" / "),
    r.chat.question,
    r.writes,
    r.correct,
    r.changed.join(" / "),
    r.chat.injected.join(" / "),
    r.chat.tools.length,
    r.expectWrite ? r.answered : "",
    r.expectWrite ? r.closed : "",
    Math.round(r.chat.ttft),
    r.otherTitle,
    r.chat.answer,
  ]);
const quote = (v) =>
  '"' +
  String(v)
    .replace(/^([=+@-])/, "'$1")
    .replaceAll('"', '""') +
  '"';
writeFileSync(
  join(root, "逐题对照.csv"),
  "\uFEFF" + exportRows.map((row) => row.map(quote).join(",")).join("\r\n") + "\r\n",
  { mode: 0o600 }
);
console.log(JSON.stringify(out, null, 2));
