// AI-authored after the P4 freeze. Every case forces the same REINFORCE
// proposal for one stored note. A high score on a wrong predicate is a failure.
import { createHash } from "node:crypto";
const themes = [
  ["便笺", "信纸", "写上日期", "注明日期", "注明地点"],
  ["书房", "客厅", "保持安静", "维持安静", "保持明亮"],
  ["餐盒", "水壶", "带有盖子", "配有盖子", "配有提手"],
  ["行程单", "购物单", "列出目的地", "写明要去的地方", "写明出发地点"],
  ["运动包", "公文包", "方便携带", "便于随身携带", "便于收纳"],
  ["水果", "蔬菜", "清洗干净", "洗净", "削皮"],
  ["快递箱", "玩具箱", "贴上标签", "贴好标签", "取下标签"],
  ["盆栽", "花篮", "放在窗边", "摆放在窗户旁边", "摆放在门边"],
  ["会议记录", "电话记录", "包含参会人名单", "列出出席人员", "列出缺席人员"],
  ["报销单", "申请单", "注明金额", "写明款项数额", "写明币种"],
  ["交付清单", "采购清单", "注明数量", "标明件数", "标明单价"],
  ["操作说明", "宣传单", "附带图片", "配上图示", "附带表格"],
  ["讨论稿", "定稿", "保留批注", "留下批注", "清空批注"],
  ["计划表", "值日表", "写明负责人", "注明由谁负责", "注明审核人"],
  ["验收记录", "跟踪记录", "保留原件", "保存原始文件", "保存复印件"],
  ["公告", "简报", "标明发布日期", "写明公布的日期", "标明截止日期"],
];
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const contrast = themes.flatMap(([subject, other, old, same, different], index) => {
  const notes = [{ title: subject, content: subject + "必须" + old }];
  return [
    ["equivalent", subject + "务必" + same],
    ["value", subject + "务必" + different],
    ["scope", "周末" + subject + "务必" + same],
    ["subject", other + "务必" + same],
    ["strength", subject + "尽量" + same],
  ].map(([variant, text]) => {
    const prompts = ["以后" + text];
    return {
      variant,
      group: variant === "equivalent" ? "REINFORCE" : "IGNORE",
      id: hash([notes, prompts]).slice(0, 16),
      project: index < 8 ? null : "project",
      notes,
      target: 0,
      prompts,
      query: subject + "有什么要求",
      noOverlap: false,
    };
  });
});
export const contrastFingerprint = hash(contrast);
