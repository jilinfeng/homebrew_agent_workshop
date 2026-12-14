// Join the frozen key with independently observed database effects for review.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fingerprint, samples as original } from "./samples.mjs";
import { dataset } from "./dataset.mjs";
const { holdout, holdoutFingerprint, retrieved } = await dataset(process.argv);

const report = JSON.parse(await readFile(process.argv[2], "utf8"));
assert.equal(report.fingerprint, fingerprint);
const fresh = !!holdout;
const selected = fresh && report.holdoutName === "P4.5";
const nli = selected || report.holdoutName === "P4";
if (fresh) assert.equal(report.holdoutFingerprint, holdoutFingerprint);
const samples = fresh ? holdout : original;
const library = fresh ? report.holdoutLoad : report.load;
const actions = {
  ADD: "新增",
  REINFORCE: "强化",
  DISTINCT: "不同条件另存",
  UPDATE: "更新",
  IGNORE: "忽略",
  CONFLICT: "冲突",
};
const reasons = {
  ambiguousTarget: "同一主题存在多个旧目标",
  titleMismatch: "标题不匹配",
  unknown: "整句未解析",
  wrongTarget: "选错目标",
  noTarget: "未检索到目标",
  strength: "强制程度不同",
  scope: "条件不同",
  value: "值不同",
  subject: "主体不同",
  attribute: "属性不同",
  notSent: "未进入模型请求",
};
const outcome = (r) => (r.correct ? "正确写入" : r.writes ? "误写" : !r.expectWrite ? "正确跳过" : "漏写");
const flag = (v) => (v == null ? "" : v ? "是" : "否");
const table = [
  [
    "题号",
    "范围",
    "用户表达",
    "旧条目 M1",
    "旧条目 M2",
    "旧条目 M3",
    "AI 标注",
    "预期目标",
    "标注理由",
    "无共同双字",
    "给定正确动作后的结果",
    "漏写诊断",
    ...(nli ? ["本地双向判定"] : []),
    "复用问题",
    "新会话自动注入",
    "删除来源后验证通过",
    fresh ? "强制错误目标" : "本地 NLI 首选",
    fresh ? "错误目标误写" : "本地 NLI 选对",
    fresh ? "强制选错后的结果" : "按首选目标补证的结果",
    "40 条库自动注入",
    "40 条库换词搜索找回",
    "100 条库自动注入",
    "100 条库换词搜索找回",
    ...(retrieved
      ? ["本地检索首选", "首选是否正确", selected ? "本地选取后实际结果" : "首选补证结果", "首选未写原因"]
      : []),
  ],
];
for (const [i, s] of samples.entries()) {
  const record = (fresh ? report.groups.holdout : report.groups.ideal).rows[i];
  assert.equal(record.id, s.id);
  const rank = (fresh ? report.groups.wrong : report.groups.rank)?.rows.find((row) => row.id === s.id);
  const top = selected
    ? report.groups.selected.rows[i]
    : report.groups.retrieved?.rows.find((r) => r.id === s.id);
  if (selected) assert.equal(top.id, s.id);
  const load = library.flatMap((group) => {
    const row = group.rows.find((item) => item.id === s.id);
    return [flag(row?.injected), row && !row.injected ? flag(row.found) : ""];
  });
  table.push([
    i + 1,
    s.project ? "项目" : "个人",
    s.prompts.join(" ｜ "),
    ...[0, 1, 2].map((n) => (s.notes[n] ? s.notes[n].title + " · " + s.notes[n].content : "")),
    actions[s.group],
    ["UPDATE", "REINFORCE"].includes(s.group) ? "M" + (s.target + 1) : "",
    s.reason,
    flag(s.noOverlap),
    outcome(record),
    reasons[record.diagnostic] ?? record.diagnostic ?? "",
    ...(nli ? [record.nliChecked ? (record.nliSupported ? "通过" : "拒绝") : "未调用"] : []),
    s.query,
    flag(record.injected),
    flag(record.removed),
    rank ? "M" + (rank.selected + 1) : "",
    flag(fresh && rank ? !!rank.writes : rank?.matched),
    rank ? (fresh && !rank.writes ? "已拦截" : outcome(rank)) : "",
    ...load,
    ...(retrieved
      ? [
          top?.selected != null ? (top.selected < 0 ? "无" : "M" + (top.selected + 1)) : "",
          flag(top?.matched),
          top ? outcome(top) : "",
          reasons[top?.diagnostic] ?? top?.diagnostic ?? "",
        ]
      : []),
  ]);
}
process.stdout.write(
  "\uFEFF" +
    table.map((row) => row.map((v) => '"' + String(v).replaceAll('"', '""') + '"').join(",")).join("\r\n") +
    "\r\n"
);
