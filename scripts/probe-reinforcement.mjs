// Offline experiment only. Do not import these illustrative patterns into the organizer.
// No database, credentials, network, model calls, or memory writes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cases } from "./memory-cases.mjs";
import { semanticActions, semanticGroups, semanticRequest } from "../src/capabilities/memory-semantic.js";

// Parse the WHOLE statement. An unmatched condition, subject or unit is a veto.
// These patterns were chosen after inspecting the development data.
function claim(raw) {
  const text = raw.normalize("NFKC").replace(/^(?:以后|今后)/u, "");
  let m = text.match(/^(?:默认)?(?:用|以|使用)(中文|汉语|英文|英语|简体中文|繁体中文)(?:回复|沟通|交流|回答)$/u);
  if (m) return "language:" + ({ 汉语: "中文", 英语: "英文" }[m[1]] ?? m[1]);
  m = text.match(/^(天气预报|气象播报)(?:用|按|采用)(摄氏度|摄氏刻度|华氏度|华氏刻度)$/u);
  if (m) return "weather:" + m[2].slice(0, 2);
  m = text.match(/^(路程|出行长度)(?:统一)?(?:按|用|采用)(公里|千米|米|英里)(?:标注)?$/u);
  if (m) return "distance:" + (m[2] === "千米" ? "公里" : m[2]);
  m = text.match(/^(消费|花销)(?:统一)?(?:以|记成|按)(人民币|CNY|RMB|美元|USD)(?:计)?$/u);
  if (m) return "spend:" + (["美元", "USD"].includes(m[2]) ? "USD" : "CNY");
  m = text.match(/^(请求超时|连接超时|读取超时)(?:用|设为|为)([1-9][0-9]?)(分钟|秒)$/u);
  if (m) return m[1] + ":" + Number(m[2]) * (m[3] === "分钟" ? 60 : 1);
}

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
  const [item] = plan.batch;
  const baseline = writes.length === 1;
  const value = claim(note.content);
  const equivalent =
    item.explicit && (!item.title || item.title === note.title) && value && value === claim(item.content);
  return { baseline, extended: Boolean(baseline || equivalent), target: note.id };
}

function force(plan, id) {
  const target = "M" + (1 + plan.catalog.findIndex((row) => row.note.id === id));
  const action = { op: "REINFORCE", refs: ["S1"], target };
  return { finish_reason: "stop", message: { content: JSON.stringify({ actions: [action] }) } };
}

const controls = [
  ["用英文沟通", "以后使用英语交流", true],
  ["气象播报按华氏刻度", "今后天气预报采用华氏度", true],
  ["出行长度用公里", "以后路程按千米标注", true],
  ["花销按美元计", "以后消费记成USD", true],
  ["连接超时为1分钟", "以后连接超时设为60秒", true],
  ["连接超时为1分钟", "以后读取超时设为60秒", false],
  ["请求超时为2分钟", "以后请求超时设为2秒", false],
  ["请求超时为1分钟", "以后请求超时设为59秒", false],
  ["用中文交流", "以后用繁体中文交流", false],
  ["用英文沟通", "以后不要用英语交流", false],
  ["气象播报用摄氏度", "以后天气预报按华氏刻度", false],
  ["体温用摄氏度", "以后气象播报按摄氏刻度", false],
  ["消费以人民币计", "以后花销按美元计", false],
  ["消费以人民币计", "以后出差花销统一记成RMB", false],
  ["路程按公里标注", "以后路程用米", false],
  ["路程按公里标注", "以后路程用千米仅限高速", false],
  ["路程按公里标注", "以后路程用千米或英里", false],
  ["默认上衣用纯棉", "以后外套用纯棉", false],
  ["变量用小写", "以后参数名用小写", false],
];
const totals = {};
function record(group, result) {
  const row = (totals[group] ??= { samples: 0, baseline: 0, extended: 0 });
  row.samples++;
  row.baseline += Number(result.baseline);
  row.extended += Number(result.extended);
}

for (const [content, prompt, expected] of controls) {
  const note = {
    id: "old",
    title: content.endsWith("沟通") ? "回复语言" : "偏好",
    sourceRun: "prior",
    revision: 1,
    kind: "preference",
    content,
  };
  const plan = planFor([prompt], [note], null);
  const result = evaluate(plan, force(plan, "old"));
  assert.equal(result.extended, expected, prompt);
  record(expected ? "positiveControls" : "negativeControls", result);
}

const dir = process.argv[2];
if (dir) {
  // Refuse to mix responses from a different fixture set, provider or prompt.
  const scorer = fileURLToPath(new URL("./compare-memory.mjs", import.meta.url));
  execFileSync(process.execPath, [scorer, "score", "full", dir]);
}
const extra = [];
for (const [index, c] of cases.entries()) {
  if (!["REINFORCE", "UPDATE", "DISTINCT"].includes(c.group)) continue;
  const plan = planFor(c.prompts, c.notes, c.project);
  if (c.group === "REINFORCE" && dir) {
    const { choice } = JSON.parse(await readFile(join(dir, "semantic-" + index + ".json"), "utf8"));
    const result = evaluate(plan, choice);
    assert.equal(result.target, "expected");
    record("capturedReinforce", result);
    if (result.extended && !result.baseline) extra.push(index + 1);
  }
  // Inject an incorrect but well-formed model action into the real validator.
  const id = c.group === "REINFORCE" ? "other" : "expected";
  const wrong = evaluate(plan, force(plan, id));
  assert.equal(wrong.extended, false);
  record("forcedWrong_" + c.group, wrong);
}
console.table(totals);
if (dir) console.log({ additionalOneBasedCases: extra });
