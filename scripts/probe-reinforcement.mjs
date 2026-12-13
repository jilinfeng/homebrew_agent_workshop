// Offline replay against the production validator. Forced actions test guardrails, not model accuracy.
// No database, credentials, network, model calls, or memory writes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cases } from "./memory-cases.mjs";
import { semanticActions, semanticGroups, semanticRequest } from "../src/capabilities/memory-semantic.js";

function planFor(prompts, notes, project) {
  const rows = prompts.map((prompt, i) => ({ prompt, created_at: new Date(i), run_id: i, session_id: i }));
  return semanticRequest("deepseek", "deepseek-flash", semanticGroups(rows, project), notes);
}

function evaluate(plan, choice) {
  // Only compare proposals that have passed production protocol validation.
  const diagnostics = {};
  const writes = semanticActions(choice, plan, diagnostics);
  const { actions } = JSON.parse(choice.message.content);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].op, "REINFORCE");
  assert.deepEqual(actions[0].refs, ["S1"]);
  assert.equal(diagnostics.rejected, 0);
  const { note, full, readonly } = plan.catalog.find((_, i) => "M" + (i + 1) === actions[0].target);
  assert.ok(full && !readonly && plan.batch.length === 1);
  if (writes.length) {
    assert.equal(writes.length, 1);
    assert.equal(writes[0].id, note.id);
    assert.equal(writes[0].revision, note.revision);
    assert.equal(writes[0].content, note.content);
  }
  return { accepted: writes.length === 1, target: note.id };
}

function force(plan, id) {
  const target = "M" + (1 + plan.catalog.findIndex((row) => row.note.id === id));
  const action = { op: "REINFORCE", refs: ["S1"], target };
  return { finish_reason: "stop", message: { content: JSON.stringify({ actions: [action] }) } };
}

const controls = [
  ["回复语言", "用英文沟通", "以后使用英语交流", true],
  ["气象播报", "气象播报按华氏刻度", "今后天气预报采用华氏度", true],
  ["出行长度", "出行长度用公里", "以后路程按千米标注", true],
  ["花销", "花销按美元计", "以后消费记成USD", true],
  ["连接超时", "连接超时为1分钟", "以后连接超时设为60秒", true],
  ["连接超时", "连接超时为1分钟", "以后读取超时设为60秒", false],
  ["请求超时", "请求超时为2分钟", "以后请求超时设为2秒", false],
  ["请求超时", "请求超时为1分钟", "以后请求超时设为59秒", false],
  ["回复语言", "用中文交流", "以后用繁体中文交流", false],
  ["回复语言", "用英文沟通", "以后不要用英语交流", false],
  ["气象播报", "气象播报用摄氏度", "以后天气预报按华氏刻度", false],
  ["体温", "体温用摄氏度", "以后气象播报按摄氏刻度", false],
  ["消费", "消费以人民币计", "以后花销按美元计", false],
  ["消费", "消费以人民币计", "以后出差花销统一记成RMB", false],
  ["路程", "路程按公里标注", "以后路程用米", false],
  ["路程", "路程按公里标注", "以后路程用千米仅限高速", false],
  ["路程", "路程按公里标注", "以后路程用千米或英里", false],
  ["上衣", "默认上衣用纯棉", "以后外套用纯棉", false],
  ["变量", "变量用小写", "以后参数名用小写", false],
];
const totals = {};
function record(group, result) {
  const row = (totals[group] ??= { samples: 0, accepted: 0 });
  row.samples++;
  row.accepted += Number(result.accepted);
}

for (const [title, content, prompt, expected] of controls) {
  const note = {
    id: "old",
    title,
    sourceRun: "prior",
    revision: 1,
    kind: "preference",
    content,
  };
  const plan = planFor([prompt], [note], null);
  const result = evaluate(plan, force(plan, "old"));
  assert.equal(result.accepted, expected, prompt);
  record(expected ? "positiveControls" : "negativeControls", result);
}

// Same note, one changed field per negative. Each positive has a close
// distractor with a different subject. No model labels are inferred here.
const contrasts = [
  [
    "回复语言",
    "默认使用英文回复",
    "以后以英语交流",
    "以后以中文交流",
    "以后只在周报用英语交流",
    "文档语言",
    "文档用英语",
  ],
  [
    "回答风格",
    "回答风格偏好为简短",
    "以后答复保持简短",
    "以后答复保持详细",
    "以后周报答复保持简短",
    "摘要风格",
    "摘要保持简短",
  ],
  [
    "天气预报",
    "天气预报用摄氏度",
    "以后气象播报采用摄氏刻度",
    "以后气象播报用华氏度",
    "以后气象播报用摄氏度仅限国内",
    "体温",
    "体温用摄氏度",
  ],
  [
    "路程",
    "路程按英里标注",
    "以后出行长度用英里",
    "以后出行长度用千米",
    "以后出行长度用英里仅限国外",
    "跑步距离",
    "跑步距离用英里",
  ],
  ["消费", "消费以人民币计", "以后花销按CNY计", "以后花销按美元计", "以后差旅花销按CNY计", "收入", "收入用CNY"],
  [
    "读取超时",
    "读取超时为1分钟",
    "以后读取超时设为60秒",
    "以后读取超时设为60分钟",
    "以后图片读取超时为60秒",
    "连接超时",
    "连接超时为60秒",
  ],
];
for (const [title, content, positive, changed, qualified, otherTitle, otherContent] of contrasts) {
  const note = { id: "old", sourceRun: "prior", revision: 1, kind: "preference", title, content };
  const near = { ...note, id: "near", title: otherTitle, content: otherContent };
  for (const [i, prefix] of ["以后", "今后", "请记住", "长期", "默认"].entries()) {
    for (const [group, input, id] of [
      ["equivalent", positive, "old"],
      ["differentValue", changed, "old"],
      ["differentCondition", qualified, "old"],
      ["wrongNeighbor", positive, "near"],
    ]) {
      const plan = planFor([prefix + input.slice(2)], i % 2 ? [near, note] : [note, near], null);
      const result = evaluate(plan, force(plan, id));
      assert.equal(result.accepted, group === "equivalent", group + " " + title + " " + prefix);
      record(group, result);
    }
  }
}

const dir = process.argv[2];
if (dir) {
  // Refuse to mix responses from a different fixture set, provider or prompt.
  const scorer = fileURLToPath(new URL("./compare-memory.mjs", import.meta.url));
  execFileSync(process.execPath, [scorer, "score", "full", dir]);
}
const acceptedCases = [];
for (const [index, c] of cases.entries()) {
  if (!["REINFORCE", "UPDATE", "DISTINCT"].includes(c.group)) continue;
  const plan = planFor(c.prompts, c.notes, c.project);
  if (c.group === "REINFORCE" && dir) {
    const { choice } = JSON.parse(await readFile(join(dir, "semantic-" + index + ".json"), "utf8"));
    const result = evaluate(plan, choice);
    assert.equal(result.target, "expected");
    record("capturedReinforce", result);
    if (result.accepted) acceptedCases.push(index + 1);
  }
  // Inject an incorrect but well-formed model action into the real validator.
  const id = c.group === "REINFORCE" ? "other" : "expected";
  const wrong = evaluate(plan, force(plan, id));
  assert.equal(wrong.accepted, false);
  record("forcedWrong_" + c.group, wrong);
}
console.table(totals);
if (dir) console.log({ acceptedOneBasedCases: acceptedCases });
