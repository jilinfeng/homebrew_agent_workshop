import test from "node:test";
import assert from "node:assert/strict";
import { memorySelection } from "../src/capabilities/memory-runtime.js";
import { searchMemories, searchPlan } from "../src/capabilities/memory.js";

const note = (title, content, patch = {}) => ({
  id: title,
  title,
  content,
  summary: content,
  kind: "preference",
  revision: 1,
  ...patch,
});
const ids = (items, query, scores) =>
  memorySelection(items, query, scores)
    .refs.map((r) => r.id)
    .sort();
const style = note("回复语言", "使用中文回复");

test("general questions retain only global style even under a strong vector hit", () => {
  const contextual = note("报价单输出格式", "报价单保存为PDF");
  for (const [title, query] of [
    ["雨衣", "请告诉我雨衣能挡风吗"],
    ["果盘", "果盘有哪些形状？"],
    ["球衣", "球衣面料如何制成"],
    ["旅行箱", "我想知道谁发明了旅行箱"],
    ["说明书", "说明书有什么用途"],
    ["Bicycle", "What is a bicycle?"],
    ["屏幕截图", "屏幕截图有何用途"],
    ["实体读物", "实体读物如何装订"],
    ["行李", "行李箱轮子怎么换"],
  ]) {
    const item = note(title, title + "必须标明批次");
    const scores = new Map([[item.id, 1]]);
    assert.deepEqual(ids([item, contextual, style], query, scores), [style.id], query);
    assert.equal(searchMemories([item], query, false, scores)[0], item);
    assert.ok(ids([item, contextual, style], "按我之前的约定，" + query, scores).includes(item.id));
  }
});
test("nested, separate and attribute mentions keep their own subjects in either order", () => {
  const trip = note("旅行", "旅行必须带上药盒");
  const suitcase = note("旅行箱", "旅行箱必须贴好标签");
  const flask = note("水壶", "水壶最好选用玻璃材质");
  const photo = note("相片", "相片必须注明摄影师");
  const avatar = note("头像", "头像最好使用正面照");
  const fork = note("果盘", "果盘必须搭配餐叉");
  const tea = note("茶点", "茶点最好搭配坚果");
  const all = [trip, suitcase, flask, photo, avatar, fork, tea, style];
  for (const items of [all, all.toReversed()]) {
    const check = (query, ...wanted) =>
      assert.deepEqual(
        ids(items, query, new Map([[flask.id, 1]])),
        [style, ...wanted].map((m) => m.id).sort(),
        query
      );
    check("旅行箱要贴什么", suitcase);
    check("旅行需要带什么", trip);
    check("旅行箱和旅行分别有什么要求", trip, suitcase);
    check("旅行和旅行箱有哪些约定", trip, suitcase);
    check("旅行箱、茶点和水壶的要求", suitcase, tea, flask);
    check("个人资料图使用什么照片", avatar);
    check("照片和个人资料图的要求", avatar, photo);
    check("茶点最好搭配什么", tea);
  }
});
test("subject filtering retains explicit lookups, scoped overrides, and unanchored dense recall", () => {
  const regular = note("闹钟", "闹钟必须配上音乐");
  const local = note("闹钟", "闹钟最好带有夜灯", { id: "project", projectId: "p" });
  const coat = note("外套面料", "外套面料用纯棉");
  const cup = note("杯子", "杯子必须选用玻璃");
  assert.deepEqual(ids([regular, local], "叫醒铃声有什么硬性要求"), []);
  assert.deepEqual(ids([cup, coat], "水杯材质要求"), [cup.id]);
  assert.ok(searchMemories([coat], "材质").includes(coat));
  assert.deepEqual(ids([regular], "起床提醒如何安排", new Map([[regular.id, 0.94]])), [regular.id]);
  assert.deepEqual(ids([regular, style], "按项目设置，闹钟有什么作用"), [style.id, regular.id].sort());
});

test("a title alias survives an unparsed body, but an attribute cannot pull unrelated notes", () => {
  const spoon = note("勺子", "勺子必须选不锈钢材质");
  const cloth = note("毛衣材质", "毛衣采用羊毛");
  assert.deepEqual(ids([spoon, cloth], "汤匙的材质限制"), [spoon.id]);
  const access = note("访问日志", "访问日志保留五天");
  const log = note("日志", "日志保留两周");
  const distractor = note("项目文档", "项目文档附上规范");
  assert.deepEqual(ids([access, log, distractor], "项目中访问日志保留多久"), [access.id]);
  assert.deepEqual(ids([access, log], "访问日志一般保留多长时间"), []);
  assert.deepEqual(ids([access, log], "按我们的约定访问日志一般保留多长时间"), [access.id]);
});

test("a lexicon term inside a longer heading does not stand in for the shorter subject", () => {
  const weekly = note("周报", "周报必须列出已完成的事项");
  const form = note("周报模板", "周报模板必须附上填写范例");
  const table = note("餐桌", "餐桌必须靠窗摆放");
  for (const items of [
    [weekly, form, table],
    [table, form, weekly],
  ]) {
    assert.deepEqual(ids(items, "项目的周报需要写哪类任务"), ["周报"]);
    assert.deepEqual(ids(items, "每周汇报的要求"), ["周报"]);
    assert.deepEqual(ids(items, "周报模板要附什么"), ["周报模板"]);
    assert.deepEqual(ids(items, "周报模板和周报的要求"), ["周报", "周报模板"]);
    assert.deepEqual(ids(items, "餐桌需要摆在哪边"), ["餐桌"]);
    assert.deepEqual(ids(items, "如何设计周报模板"), []);
    assert.deepEqual(ids(items, "按照本项目的约定如何设计周报模板"), ["周报模板"]);
  }
});

const copy = note("的房源推广文案", "以后我的房源推广文案固定用第一人称,最后写一句邀约");
test("statistical reports exclude copywriting preferences from recall, dense hits and tool lookups", () => {
  for (const topic of [
    "改看本月。带看十二组，新增客户六位，维护房源八套。写成简表。",
    "把本周的房源新增数量汇总成周报。", "门店日报，写出推广文案发布数量。", "输出房源维护统计表。",
    "整理上月房源维护数据，做份月报。", "门店月报里推广文案发布了三篇", "写一份月报，汇总房源文案数量",
    "维护房源八套，写成简表", "统计房源推广文案的发布量", "以后门店月报默认用表格",
    "门店周报，发布了三篇推广文案", "统计本周发布了多少篇推广文案。", "做一份房源周报，统计已发布的推广文案。",
    "生成推广文案发布数量表", "什么是房源维护统计表？",
  ]) {
    const plan = searchPlan([copy, style], topic);
    assert.deepEqual(plan.rank(), [style], topic);
    assert.deepEqual(plan.rank(new Map([[copy.id, 0.99]])), [style], topic);
    assert.equal(plan.permitsLookup(copy, { query: "房源" }), false, topic);
    assert.equal(plan.permitsLookup(copy, { id: copy.id }), false, topic);
    assert.equal(plan.permitsLookup(style, {}), true);
  }
  assert.deepEqual(searchMemories([copy], "房源维护统计表"), [copy]);
});

test("writing, mixed deliverables and unrelated preferences keep their existing relevance", () => {
  for (const topic of ["采光好、带露台，写一段房源推广文案。", "给一套有花园的住宅写一段推广文案。",
    "写一段新房源文案。", "根据这些照片做宣传文案", "做一份门店月报，另外帮我拟一则推广文案。",
    "一份门店月报和一份房源推广文案", "把房源宣传稿写成简表", "先写房源推广文案，再给我门店月报",
    "写一份推广文案，另做一张推广文案发布数量统计表", "门店月报和推广文案各一份"]) {
    assert.deepEqual(ids([copy], topic), [copy.id], topic);
  }
  const report = note("房源日报", "我的房源日报默认列出推广文案发布数量");
  assert.deepEqual(ids([copy, report], "房源日报统计本周推广文案发布量"), [report.id]);
  const screening = note("我的购房筛选结果", "我的购房筛选结果默认用表格");
  assert.deepEqual(ids([screening], "只做纸面筛选。甲屋两室精装，乙屋三室毛坯。先只要精装。"), [screening.id]);
});

test("general maintenance and tutorials do not import purchase or project decisions", () => {
  for (const [title, question] of [
    ["登山杖", "登山杖磨损了怎么处理"], ["配置文件", "配置文件乱码怎么办"],
    ["滤芯", "滤芯多久更换一次"], ["清单", "如何用办公软件制作清单"],
    ["安装包", "安装包如何解压"], ["日志", "日志一般放在哪"],
  ]) {
    const rule = note(title, title + "必须标明批次");
    assert.deepEqual(ids([style,rule], question), [style.id]);
    assert.ok(ids([style,rule], "按我的约定，" + question).includes(title));
  }
});

test("an accessory cannot inherit its subject's exact span", () => {
  const hat = note("帽子", "帽子必须配有防风绳");
  const box = note("帽子收纳盒", "帽子收纳盒放在衣柜顶层");
  const items = [box,hat];
  assert.deepEqual(ids(items,"帽子必须配什么配件",new Map([[box.id,1]])),[hat.id]);
  assert.deepEqual(ids(items,"帽子收纳盒放在哪里"),[box.id]);
  assert.deepEqual(ids(items,"帽子和帽子收纳盒分别有什么要求"), [hat.id,box.id]);
});

test("project card and restricted output guidance are attached to the matching request", async () => {
  const { outputGuidance } = await import("../src/workbench/chat/prompt.js");
  assert.match(outputGuidance("列出这位客户的已知需求。", "zh"),/不查目录/);
  assert.match(outputGuidance("写一张需求卡，只列预算", "zh"),/严格/);
  assert.equal(outputGuidance("介绍光合作用", "zh"),"");
});

test("memory guidance preserves the user's grouping and detailed card requests", async () => {
  const { memoryTaskHint } = await import("../src/capabilities/memory-runtime.js");
  assert.match(memoryTaskHint("比较两款设备"),/across ALL options/);
  assert.match(memoryTaskHint("制作推荐卡"),/known value/);
  assert.equal(memoryTaskHint("制作推荐卡并详细分析优劣"),"");
  assert.equal(memoryTaskHint("写内部会议提醒"),"");
});

test("named store boundaries apply before ranking, vector boosts, follow-ups and tool reads", () => {
  const a = note("甲店营业规则", "甲店工作日 08:00 至 19:15 营业，禁止携带宠物。", {kind:"fact"});
  const b = note("乙店营业规则", "乙店每日 10:30 至 21:30 营业，允许宠物，需电话预约。", {kind:"fact"});
  for (const [topic, expected] of [
    ["甲店平时哪几天开门、几点营业到几点、能带宠物吗？只给一句话。", [a]],
    ["再说一下乙店，几点营业到几点、能带宠物吗？只给一句话。", [b]],
    ["丙店几点营业到几点、能带宠物吗？没有明确资料请直接说不知道。", []],
    ["比较甲店和乙店营业规则", [a,b]],
  ]) {
    const plan = searchPlan([a,b], topic);
    for (const m of [a,b]) {
      const selected = memorySelection([a,b], topic, new Map([[m.id,1]]), {historyPrompts:["查询甲店营业规则"]});
      assert.deepEqual(new Set(selected.refs.map(r=>r.id)), new Set(expected.map(n=>n.id)), topic);
      assert.equal(plan.permitsLookup(m, {id:m.id}), expected.includes(m));
      assert.equal(plan.permitsLookup(m, {query:"宠物"}), expected.includes(m));
      assert.equal(Boolean(selected.files.personal[m.id]), expected.includes(m));
    }
  }
  assert.deepEqual(searchMemories([a,b],"营业规则"),[a,b]);
});
