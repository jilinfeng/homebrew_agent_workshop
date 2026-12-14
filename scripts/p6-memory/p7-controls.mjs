// Force well-formed proposals, including ones a careful organizer would
// already reject. Never send the expected outcome or a generated label to NLI.
import assert from "node:assert/strict";
import { semanticGroups, semanticRequest, reviewedActions } from "../../src/capabilities/memory-semantic.js";
assert.ok(process.env.MEMORY_NLI_SOCKET);
globalThis.fetch = () => {
  throw Error("Offline only");
};
const refsOnly = process.argv.includes("--refs");
const groups = [
  ["病历夹", "资料夹", "注明", "标出", "日期", "时间"],
  ["试卷", "答题卡", "标明", "写明", "分值", "名次"],
  ["卡片", "便条", "标注", "注明", "出处", "用途"],
  ["展签", "标本", "写上", "注明", "作者", "译者"],
  ["脚本", "大纲", "包含", "附有", "旁白", "对白"],
  ["登山杖", "雨伞", "配备", "装有", "腕带", "挂钩"],
  ["传单", "折页", "附上", "附带", "插画", "相片"],
  ["门票", "请柬", "注明", "标明", "场次", "排号"],
  ["背心", "雨衣", "配有", "带有", "衣领", "袖口"],
  ["画布", "帆布", "保持", "维持", "干燥", "湿润"],
  ["书柜", "碗柜", "配备", "装有", "玻璃门", "木门"],
  ["海图", "路书", "标注", "标明", "航线", "航向"],
  ["封套", "封条", "使用", "采用", "透明胶", "双面胶"],
  ["车票", "船票", "列出", "注明", "目的地", "始发地"],
  ["礼盒", "纸箱", "包含", "附带", "贺卡", "名贴"],
  ["工牌", "学生证", "附上", "配上", "照片", "姓名"],
];
const byType = {};
for (const [name, other, verb, alias, value, changed] of groups) {
  const left = ["", name, "必须", verb, value];
  const note = {
    title: name,
    content: left.join(""),
    sourceRun: "old",
    kind: "preference",
    revision: 1,
    id: "a",
    locked: false,
  };
  const right = ["", name, "务必", alias, value];
  const controls = {
    equivalent: right,
    wrongSubject: right.with(1, other),
    changedValue: right.with(4, changed),
    differentModal: right.with(2, "尽量"),
    missingNegation: right.with(3, "不" + alias),
    condition: right.with(0, "工作日"),
    number: right.with(4, "两个" + value),
    conjunction: right.with(4, value + "和" + changed),
    direction: right.with(3, "提前" + alias),
  };
  for (const [key, parts] of Object.entries(controls)) {
    const entries = semanticGroups(
      [{ prompt: "以后" + parts.join(""), run_id: "new", created_at: new Date(0) }],
      null
    );
    assert.equal(entries.length, 1);
    const plan = semanticRequest("deepseek", "deepseek-flash", entries, [note]);
    const action = { op: "REINFORCE", refs: ["S1"], target: "M1" };
    if (!refsOnly) action.slots = [left, parts];
    const stats = {};
    const results = await reviewedActions(
      { finish_reason: "stop", message: { content: JSON.stringify({ actions: [action] }) } },
      plan,
      stats
    );
    assert.ok(!stats.unavailable);
    const summary = (byType[key] ??= { total: 0, judged: 0, writes: 0, accepted: [] });
    summary.total++;
    summary.judged += stats.checked ?? 0;
    summary.writes += results.length;
    if (results.length) summary.accepted.push(name);
  }
}
console.log(JSON.stringify(byType, null, 2));
assert.ok(
  Object.entries(byType).every(([k, g]) => k === "equivalent" || g.writes === 0),
  "false reinforcement"
);
