// Fresh AI-labelled retrieval probes after 23d70c9. Exercise the production
// selector with local dense scores against one shared library. No write labels.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { memorySelection } from "../../src/capabilities/memory-runtime.js";
import { vectorScores } from "../../src/capabilities/memory-vectors.js";
const pairs = [
  ["题签", "必须写上藏书人", "题签写上什么", "题签需要注明谁"],
  ["水壶", "最好选用玻璃材质", "水壶选用什么材料", "水壶最好用哪种材质"],
  ["果盘", "必须搭配餐叉", "果盘搭配什么", "果盘要准备什么餐具"],
  ["日程卡", "必须列出休息时段", "日程卡列出哪些时段", "日程卡需要标什么"],
  ["花束", "必须附带贺卡", "花束附带什么", "花束需要配什么东西"],
  ["便条", "必须标注房间号", "便条标注什么", "便条需要写哪个号码"],
  ["球衣", "必须印上队徽", "球衣需要印上什么", "球衣图案有啥约定"],
  ["收纳盒", "必须放在衣柜顶层", "收纳盒放在哪里", "收纳盒应该摆在哪儿"],
  ["茶点", "最好搭配坚果", "茶点搭配什么", "茶点最好配哪种小食"],
  ["救生衣", "必须带有反光条", "救生衣带有什么", "救生衣的硬性规定是什么"],
  ["车钥匙", "必须挂在墙上", "车钥匙需要放在哪里", "车钥匙放在什么位置"],
  ["收据", "必须注明品名", "收据注明哪些信息", "收据要标明什么内容"],
  ["雨衣", "最好配有帽子", "雨衣最好带有什么", "雨衣配件有什么偏好"],
  ["旅行箱", "必须贴好标签", "旅行箱需要贴什么", "旅行箱必须加什么标识"],
  ["鞋架", "必须保持整洁", "鞋架保持什么状态", "鞋架怎么整理才合要求"],
  ["旅行", "必须带上药盒", "旅行带上什么", "旅行必带的物品有哪些"],
  ["筷子", "必须套上布套", "买筷需要配什么", "筷子需要带什么附件"],
  ["买票", "必须保留票根", "购票保留什么", "买票之后要留下什么"],
  ["衬衫", "必须配上领针", "衬衣配上什么", "衬衫必须搭配什么饰品"],
  ["水杯", "必须配有杯套", "杯子带有什么", "水杯得配什么"],
  ["图片", "必须附带版权声明", "图像附带什么", "图片须附上哪种声明"],
  ["书单", "必须注明出版社", "图书清单注明什么", "书单要标明哪些信息"],
  ["合同", "必须标注生效时间", "合约标注什么", "合同应标出哪个时间"],
  ["头像", "最好使用正面照", "个人资料图使用什么照片", "头像最好选什么样的"],
  ["幻灯片", "必须包含演讲者简介", "演示文稿包含什么", "幻灯片需要介绍谁"],
  ["相片", "必须注明摄影师", "照片注明谁", "相片上标出什么人"],
  ["章节索引", "必须列出附录", "目录列出哪些部分", "章节索引里必须有什么"],
  ["压缩包", "必须包含字体", "打好的文件包包含哪些资源", "压缩包要带上什么"],
  ["页眉", "必须注明部门名称", "页面顶端注明什么", "页眉需要带哪个名称"],
  ["配图", "必须保留水印", "插图保留什么", "配图哪些元素得保留"],
  ["策划案", "必须附上预算表", "策划案附上什么", "策划案带哪张表"],
  ["邀请函", "必须列出嘉宾姓名", "邀请函列出哪些人", "邀请函需要写明谁的名字"],
  ["出版说明", "必须标注印次", "出版说明标注哪项信息", "出版说明应标注什么"],
  ["签到单", "必须包含部门栏", "签到单包含什么栏目", "签到单需要加上哪一栏"],
  ["值班记录", "必须保存纸质副本", "值班记录保存什么", "值班记录用哪种介质留存"],
  ["展板", "必须注明展期", "展板注明什么", "展板需要写哪个时间段"],
  ["投影片", "必须提供文字稿", "投影片提供什么", "投影片还要配什么文稿"],
  ["目录页", "必须附带返回链接", "目录页附带哪些链接", "目录页的链接通向哪儿"],
  ["说明图", "必须标明尺寸", "说明图标明什么", "说明图要注明哪些数据"],
  ["宣传册", "必须写明开放时间", "宣传册写明什么", "宣传册里要说明哪个时段"],
];
const controls = [
  "什么是题签",
  "水壶的工作原理是什么",
  "茶点的起源是什么",
  "收纳盒有什么用",
  "谁发明了旅行箱",
  "球衣面料如何制成",
  "雨衣能挡风吗",
  "果盘有哪些形状",
  "挂钟和日历有什么区别",
  "咖啡会影响睡眠吗",
  "如何辨别合同真伪",
  "压缩包为什么能减小体积",
  "解释一下摄影中的曝光",
  "怎样判断照片是否过曝",
  "目录页有什么作用",
  "插图和漫画有何区别",
  "图片有哪些常见文件类型",
  "展板用什么材料制成",
  "讲个关于乐器的故事",
  "怎么算圆的周长",
];
const notes = pairs.map(([title, body], i) => ({
  title,
  content: title + body,
  summary: title + body,
  kind: i < 20 ? "preference" : "decision",
  projectId: i < 20 ? null : "demo",
  id: String(i),
  revision: 1,
}));
const probes = [
  ...pairs.flatMap(([, , a, b], i) => [a, b].map((query) => ({ query, target: notes[i].id }))),
  ...controls.map((query) => ({ query, target: null })),
];
const fingerprint = createHash("sha256")
  .update(JSON.stringify([pairs, controls]))
  .digest("hex");
assert.equal(new Set(probes.map((p) => p.query)).size, 100);
assert.equal(fingerprint, "5b9a3650e5f5727c4b5e71668e95193c9e81f75c035109bca0ebc266d3cd402a");
const rows = [];
for (let i = 0; i < probes.length; i += 10) {
  const batch = probes.slice(i, i + 10);
  const scores = await vectorScores(
    batch.map((p) => p.query),
    notes,
    ["P45", "questions", fingerprint],
    5000
  );
  assert.equal(scores.length, batch.length, "start the local vector service");
  for (const [j, p] of batch.entries()) {
    const ids = memorySelection(notes, p.query, scores[j]).refs.map((r) => r.id);
    rows.push({
      ...p,
      hits: ids.map((id) => notes[id].title),
      correct: p.target == null ? !ids.length : ids.includes(p.target),
      first: p.target != null && ids[0] === p.target,
    });
  }
}
console.log(
  JSON.stringify(
    {
      fingerprint,
      injected: rows.filter((r) => r.target != null && r.correct).length,
      first: rows.filter((r) => r.first).length,
      unrelated: rows.filter((r) => r.target == null && !r.correct).length,
      rows,
    },
    null,
    2
  )
);
