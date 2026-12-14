// Join the original answers to the two disposable database runs by case.
// No new answer is inferred from a successful write.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { holdout, holdoutFingerprint } from "./p7.mjs";

const dir = process.argv[2];
const prior = ".w7-runs/p7";
const read = (root, file) => readFileSync(join(root, file), "utf8");
assert.equal(JSON.parse(read(prior, "summary.json")).holdoutFingerprint, holdoutFingerprint);
const live = read(prior, "main.jsonl")
  .trim()
  .split("\n")
  .map(JSON.parse)
  .filter((r) => r.arm === "semantic");
const rows = new Map(live.map((r) => [r.index, r]));
assert.equal(rows.size, holdout.length);
assert.equal(live.length, rows.size);
const reports = ["P7-original", "P7.5-refs-only"].map((name, index) => {
  const data = JSON.parse(read(dir, "result" + index + ".json"));
  assert.equal(data.protocol, name);
  assert.equal(data.rows.length, holdout.length);
  return data.rows;
});
const table = [
  [
    "题号",
    "范围",
    "预期动作",
    "无共同双字符",
    "旧目标正文",
    "新输入",
    "P7 实测写入",
    "原回执回放",
    "编号模拟",
    "编号模拟保存正文",
    "自动注入",
    "来源撤回",
    "P7 原问题",
    "P7 原回答（本轮未重生成）",
  ],
];
function outcome(r) {
  if (r.correct) return "写对";
  if (r.writes) return "误写";
  if (r.blockedAdds) return "拦截新增";
  if (!r.expectWrite) return "正确跳过";
  if (!r.sent) return "前置筛选";
  if (r.ungrounded) return "分段无效";
  if (r.nliChecked) return "语义未通过";
  return "未写入";
}
for (const [index, s] of holdout.entries()) {
  const orig = rows.get(index);
  const [a, b] = reports.map((report) => report[index]);
  for (const r of [a, b]) {
    assert.equal(r.id, s.id);
    assert.equal(r.number, index + 1);
    assert.equal(r.sent, orig.sent);
    assert.equal(r.group, s.group);
  }
  table.push([
    index + 1,
    s.project ? "项目" : "个人",
    s.group,
    s.noOverlap ? "是" : "",
    s.notes[s.target]?.content ?? "",
    s.prompts.join(" / "),
    outcome(orig),
    outcome(a),
    outcome(b),
    b.saved.join(" / "),
    b.injected ?? "",
    b.removed ?? "",
    orig.chat.question,
    orig.chat.answer,
  ]);
}
const quote = (v) =>
  '"' +
  String(v)
    .replace(/^([=+@-])/, "'$1")
    .replaceAll('"', '""') +
  '"';
process.stdout.write("\uFEFF" + table.map((row) => row.map(quote).join(",")).join("\r\n") + "\r\n");
