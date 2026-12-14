import assert from "node:assert/strict";
import test from "node:test";
import { parseClaim, compareClaims, aliasTitles } from "../src/capabilities/memory-claims.js";
import {
  semanticGroups,
  semanticActions,
  semanticRequest,
  conflictingTopics,
} from "../src/capabilities/memory-semantic.js";
import { memorySelection } from "../src/capabilities/memory-runtime.js";
import { searchMemories } from "../src/capabilities/memory.js";

function note(title, content, id = "n") {
  return { title, content, id, kind: "preference", revision: 1, sourceRun: "old", locked: false };
}
const group = (...messages) =>
  semanticGroups(
    messages.map((prompt, i) => ({ prompt, run_id: "r" + i, created_at: new Date(i) })),
    null
  );
function reinforce(notes, prompt, position = 1) {
  const plan = semanticRequest("qwen", "test", group(prompt), notes);
  const actions = [{ op: "REINFORCE", target: "M" + position, refs: ["S1"] }];
  return semanticActions({ finish_reason: "stop", message: { content: JSON.stringify({ actions }) } }, plan);
}

test("compositional paraphrases preserve direction, modality and full literal subject", () => {
  for (const [title, before, after, contrast] of [
    ["图标", "图标保存为SVG", "以后图标采用可缩放矢量图形格式", "以后图标默认采用SVG"],
    ["文件名", "文件名全用大写字母", "以后文件名一律采用uppercase", "以后文件名一律采用lowercase"],
    ["围巾", "围巾选纯棉", "以后围巾使用全棉", "以后围巾只用纯棉"],
    ["绿茶", "绿茶不加冰块", "以后喝green tea时免冰", "以后绿茶加冰"],
    ["打卡时间", "打卡时间精确至秒", "以后打卡时间以秒为最小单位", "以后打卡时间精确至毫秒"],
    [
      "测试程序",
      "测试程序出错时写标准错误流",
      "以后测试程序失败将错误信息输出到stderr",
      "以后测试程序成功写stderr",
    ],
    ["发布分支", "发布分支上禁止直接提交", "以后禁止在发布分支上径直提交代码", "以后开发分支上禁止直接提交"],
    [
      "编目器刷新间隔",
      "编目器刷新间隔设为1分钟",
      "以后把编目器的刷新间隔设置为60秒",
      "以后把归档器的刷新间隔设为60秒",
    ],
    ["诗集行距", "诗集行间距为12磅", "今后将诗集的行距设为12pt", "以后诗集行距设为12px"],
    ["冥想", "冥想时长为半小时", "以后冥想两刻钟", "以后冥想至少30分钟"],
    ["页眉", "页眉居中放页码", "以后每页顶部正中央显示该页的序号", "以后页脚居中印页码"],
  ]) {
    const old = note(title, before);
    assert.equal(compareClaims(parseClaim(before), parseClaim(after)), "equivalent", before);
    assert.equal(reinforce([old], after)[0]?.content, before, after);
    for (const wrong of [
      contrast,
      after + "仅限工作日",
      after + "或另行协商",
      after.replace(/^(以后|今后)/u, "以后不要"),
    ]) {
      assert.deepEqual(reinforce([old], wrong), [], wrong);
    }
  }
});

test("only a compatible independent automatic neighbour permits a unique exact vote", () => {
  for (const [title, old, prompt, other, conflict] of [
    ["起床照明", "起床前开灯", "以后起床之前开灯", "起床后关灯", "起床前关灯"],
    ["会议时长", "会议最多60分钟", "以后会议最多一小时", "会议至少半小时", "会议至少90分钟"],
    [
      "发票打印方式",
      "发票必须双面打印",
      "以后发票务必印在纸的正反两面",
      "发票尽量双面打印",
      "发票尽量单面打印",
    ],
    [
      "编译器",
      "编译器失败写stderr",
      "以后编译器出错写标准错误流",
      "编译器成功写stdout",
      "编译器失败写stdout",
    ],
  ]) {
    const a = note(title, old),
      b = note(title, other, "b");
    const [result] = reinforce([b, a], prompt, 2);
    assert.equal(result?.id, a.id, old);
    assert.deepEqual(result.neighbour, { id: b.id, revision: b.revision });
    assert.deepEqual(reinforce([b, a], prompt), []);
    for (const change of [
      { locked: true },
      { sourceRun: null },
      { content: conflict },
      { content: old },
      { content: other + "仅限周末" },
      { summary: "不完整" },
    ])
      assert.deepEqual(reinforce([a, { ...b, ...change }], prompt), []);
    assert.deepEqual(reinforce([a, b, { ...b, id: "c" }], prompt), []);
  }
});

test("unparsed or contradictory statements can still veto through aliases", () => {
  for (const other of ["以后配图使用PNG", "以后不要配图存成SVG", "以后配图采用SVG仅限周末"]) {
    const conflicts = conflictingTopics(group("以后插图使用SVG", other));
    assert.ok(conflicts.has("插图格式"), other);
  }
  assert.ok(aliasTitles("配图", "以后配图采用SVG", { barrier: true }).includes("插图"));
  assert.equal(parseClaim("以后将清单的行距设为不低于两厘米"), undefined);
});

test("automatic recall rejects generic terms and wrong phases, while scoped priorities remain intact", () => {
  const format = note("显示格式", "占比显示成百分数");
  const slot = note("箱子46", "箱子46统一放在架上");
  assert.deepEqual(memorySelection([format, slot], "如何挑选显示器").refs, []);
  assert.deepEqual(memorySelection([format, slot], "以后合同保存46天").refs, []);
  assert.deepEqual(searchMemories([format], "显示"), [format]);
  const before = note("离家照明", "出门前关灯"),
    after = note("离家照明", "离家后开灯", "after");
  assert.equal(memorySelection([before, after], "出门之后灯怎么处理").refs[0]?.id, "after");
  assert.equal(memorySelection([before, after], "以后出门之后开灯").refs[0]?.id, "after");
  assert.deepEqual(memorySelection([before], "离家后开不开灯", new Map([["n", 0.96]])).refs, []);
  assert.deepEqual(memorySelection([{ ...before, locked: true }, after], "以后出门之后开灯").refs, []);
  assert.deepEqual(memorySelection([{ ...before, projectId: "local" }, after], "以后出门之后开灯").refs, []);
});

test("P3.5 compares exact quantities, bounds and assignment syntax on unseen names", () => {
  for (const [title, old, prompt, wrong] of [
    [
      "信标采样间隔",
      "信标采样间隔至少一刻钟",
      "请记住，今后将信标的采样间隔设置为不少于15 min",
      "以后信标采样间隔至多15分钟",
    ],
    ["纪要字号", "纪要字号设为十二磅", "以后请把纪要的字体大小设成12pt", "以后纪要字体大小是12px"],
    ["练琴", "练琴时长上限为半小时", "以后练琴最多两刻钟", "以后练琴少于30分钟"],
    [
      "系统日志",
      "系统日志缓存时长设为两周",
      "以后系统日志的缓存时长设定为14日",
      "以后系统日志缓存时长是14小时",
    ],
    ["页脚", "页脚左侧显示当前页的编号", "以后页面底端靠左印页码", "以后页面顶端靠左印页码"],
    ["安装包", "安装包务必带校验和", "以后安装包必须附上checksum", "以后安装包尽量附带checksum"],
    ["豆浆", "豆浆煮沸后再喝", "以后把豆浆煮沸后饮用", "以后豆浆加热后喝"],
    ["游泳", "游泳结束马上淋浴", "以后游泳之后立刻淋浴", "以后游泳后淋浴"],
    ["车站", "到站后先寄存行李", "今后抵达目的站第一件事是寄存箱包", "以后抵达机场后先寄存箱包"],
    ["测试日志", "测试日志按周分割", "以后测试日志每周单独一个文件", "以后测试日志每天一个文件"],
  ]) {
    const target = note(title, old);
    assert.equal(reinforce([target], prompt)[0]?.id, target.id, prompt);
    for (const negative of [
      wrong,
      prompt + "除非另有规定",
      prompt + "或保持原样",
      prompt.replace(/以后|今后/u, "以后不要"),
    ])
      assert.deepEqual(reinforce([target], negative), [], negative);
  }
  for (const raw of ["约十分钟", "两三秒", "1m", "一小时左右", "半天", "0秒", "三个月", "1MS", "十几分钟"])
    assert.equal(parseClaim("以后计量器等待时间为" + raw), undefined, raw);
});

test("same-name bounds must intersect and remain disambiguated in both recall directions", () => {
  const lower = note("统计器重试间隔", "统计器重试间隔至少十五秒", "lower");
  const upper = note("统计器重试间隔", "统计器重试间隔上限是1分钟", "upper");
  const prompt = "今后统计器重试间隔不超过60s";
  assert.equal(reinforce([upper, lower], prompt)[0]?.id, upper.id);
  assert.deepEqual(reinforce([upper, { ...lower, content: "统计器重试间隔至少两分钟" }], prompt), []);
  assert.equal(memorySelection([upper, lower], "统计器重试间隔最短多久").refs[0]?.id, lower.id);
  assert.equal(memorySelection([lower, upper], "统计器重试间隔上限是多少").refs[0]?.id, upper.id);
  assert.ok(
    conflictingTopics(group("请记住，今后备份文件保存一周", "请记住，今后备份不要保存一周")).has("备份保留期")
  );
});

test("general knowledge and conversions keep global style while personal and direct lookups still work", () => {
  const saved = note("午睡时长", "午睡最多半小时");
  const style = note("回复语言", "默认使用中文回复", "style");
  const dense = new Map([["n", 0.98]]);
  for (const query of ["什么是午睡", "普通人一天睡多久", "请帮我把十分钟换算成秒", "把午睡的30分钟换算成秒"]) {
    assert.deepEqual(
      memorySelection([saved, style], query, dense).refs.map((m) => m.id),
      ["style"]
    );
    assert.equal(searchMemories([saved], query, false, dense)[0]?.id, saved.id);
  }
  assert.equal(memorySelection([saved], "把我约定的午睡时长换算成秒", dense).refs[0]?.id, saved.id);
  for (const query of ["午睡为什么能提神","午睡的好处有哪些","午睡一般需要多久"]) {
    assert.deepEqual(memorySelection([saved],query,dense).refs,[]);
    assert.equal(memorySelection([saved],"按我之前的约定，"+query,dense).refs[0]?.id,saved.id);
  }
  const format = note("账单", "账单保存为PDF");
  for (const query of ["账单保存为什么格式", "账单类型设为什么", "账单导出为什么文件"]) {
    assert.deepEqual(memorySelection([format], query).refs.map(m => m.id), [format.id]);
  }
  assert.deepEqual(memorySelection([format], "账单为什么要保留", dense).refs, []);
  const failure = note("脚本", "脚本出错时写stderr");
  const success = note("脚本", "脚本成功时写stdout", "success");
  assert.equal(memorySelection([failure, success], "脚本成功写到哪儿").refs[0]?.id, success.id);
  assert.deepEqual(memorySelection([failure], "脚本成功写到哪儿", dense).refs, []);
});
