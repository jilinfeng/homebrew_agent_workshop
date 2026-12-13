import test from "node:test";
import assert from "node:assert/strict";
import { memoryTopic } from "../src/capabilities/memory.js";
import { prepareSemantic } from "../src/capabilities/memory-organizer.js";
import { semanticActions, semanticGroups, semanticRequest } from "../src/capabilities/memory-semantic.js";

const note = {
  id: "prior",
  title: "路程",
  content: "路程按公里标注",
  revision: 3,
  kind: "preference",
  sourceRun: "old",
};
const prompt = "以后出行长度统一用千米";
const rows = (prompts) =>
  prompts.map((prompt, i) => ({ prompt, session_id: i, run_id: "r" + i, created_at: new Date(i), aged: true }));
const plan = (prompts, notes = [note]) =>
  semanticRequest("qwen", "offline", semanticGroups(rows(prompts), null), notes);
const vote = (...refs) => ({ op: "REINFORCE", target: "M1", refs });
const decide = (p, ...actions) =>
  semanticActions({ finish_reason: "stop", message: { content: JSON.stringify({ actions }) } }, p);
function prepare(prompts, notes, blocked, applied = [], project = null) {
  return prepareSemantic(
    { query: async () => {} },
    project,
    rows(prompts),
    notes,
    blocked,
    (entry) => applied.push(entry),
    "qwen",
    { id: "offline" }
  );
}

test("one or split equivalent actions preserve the old note and only add source IDs", () => {
  const p = plan([prompt, "今后路程用千米"]);
  for (const actions of [[vote("S1", "S2")], [vote("S1"), vote("S2")]]) {
    const [entry] = decide(p, ...actions);
    assert.ok(entry);
    for (const field of ["content", "id", "revision", "title", "kind"]) assert.equal(entry[field], note[field]);
    assert.deepEqual(entry.explicitRuns, ["r0", "r1"]);
  }
  assert.deepEqual(decide(plan([prompt]), { op: "UPDATE", target: "M1", refs: ["S1"] }), []);
  assert.deepEqual(decide(plan([prompt]), { op: "ADD", refs: ["S1"] }), []);
});

test("weaker or qualified statements and ambiguous, locked or narrower targets cannot gain support", () => {
  for (const text of [
    "我平时出行长度用千米",
    "以后出行长度用千米仅限高速",
    "以后出行长度不要用公里",
    "以后步行路程用千米",
    "以后出行长度用千米并显示耗时",
  ]) {
    assert.deepEqual(decide(plan([text]), vote("S1")), [], text);
  }
  for (const old of [
    { ...note, title: "冬季路程" },
    { ...note, content: "路程用公里且显示耗时" },
  ]) {
    assert.deepEqual(decide(plan([prompt], [old]), vote("S1")), []);
  }
  for (const old of [
    { ...note, locked: true },
    { ...note, sourceRun: null },
    { ...note, summary: "公里" },
  ]) {
    assert.throws(() => decide(plan([prompt], [old]), vote("S1")), /Invalid semantic/);
  }
  assert.deepEqual(
    decide(plan([prompt], [note, { ...note, id: "another", title: "距离", content: "路程用英里" }]), vote("S1")),
    []
  );
  assert.deepEqual(decide(plan([prompt, "以后天气预报用摄氏度"]), vote("S1", "S2")), []);
});

test("alias conflicts veto votes before slicing, including exact repeats, without blocking unrelated topics", async () => {
  const applied = [];
  const conflict = "以后路程按英里标注";
  const ready = await prepare([prompt, conflict, "以后图标用蓝色"], [note], new Map(), applied);
  assert.deepEqual(
    ready.batch.map((m) => m.text),
    ["以后图标用蓝色"]
  );
  const exact = { ...note, content: "以后路程用公里" };
  await prepare([exact.content, "以后出行长度用英里"], [exact], new Map(), applied);
  assert.deepEqual(applied, []);
  const filler = Array.from({ length: 16 }, (_, i) => "以后报告" + i + "采用表格");
  const p = await prepare([prompt, ...filler, conflict], [note], new Map());
  assert.ok(!p.batch.some((m) => m.text === prompt));
  for (const other of [conflict, "以后路程不要用公里", "以后路程不能用公里", "以后路程用公里仅限高速"]) {
    assert.deepEqual(decide(plan([prompt, other]), vote("S1"), { op: "IGNORE", refs: ["S2"] }), []);
  }
});

test("a competing instruction or conflict on an alias vetoes only that family", () => {
  const language = { ...note, title: "回复语言", content: "默认使用中文回复" };
  for (const conflict of ["以后不要用中文回答", "以后用英文回复"]) {
    const p = plan(["今后以汉语交流", conflict, "以后图标用蓝色"], [language]);
    const writes = decide(p, vote("S1"), { op: "IGNORE", refs: ["S2"] }, { op: "ADD", refs: ["S3"] });
    assert.deepEqual(
      writes.map((w) => w.title),
      ["图标"]
    );
  }
  const p = plan([prompt, "以后路程用千米"]);
  assert.deepEqual(decide(p, vote("S1"), { op: "CONFLICT", refs: ["S2"] }), []);
});

test("direct replay checks beyond the request cap and reports ambiguous targets separately", () => {
  const filler = Array.from({ length: 16 }, (_, i) => "以后报告" + i + "采用表格");
  const p = plan([prompt, ...filler, "以后路程用英里"]);
  assert.ok(p.batch.length < 18);
  const ignore = p.batch.slice(1).map((_, i) => ({ op: "IGNORE", refs: ["S" + (i + 2)] }));
  assert.deepEqual(decide(p, vote("S1"), ...ignore), []);
  const reasons = new Set();
  const ambiguous = plan([prompt], [note, { ...note, id: "second", title: "距离", locked: true }]);
  assert.deepEqual(
    semanticActions(
      { finish_reason: "stop", message: { content: JSON.stringify({ actions: [vote("S1")] }) } },
      ambiguous,
      { reasons }
    ),
    []
  );
  assert.deepEqual([...reasons], ["ambiguousTarget"]);
});

test("aliases obey never-learn, deletion cutoff and project boundaries before model dispatch", async () => {
  const block = (permanent, cutoff) => new Map([[memoryTopic(null, "路程"), { permanent, cutoff: new Date(cutoff) }]]);
  assert.equal(await prepare([prompt], [note], block(true, -1)), undefined);
  assert.equal(await prepare([prompt], [], block(false, 0)), undefined);
  assert.ok(await prepare([prompt], [], block(false, -1)));
  assert.ok(await prepare([prompt], [], block(true, 0), [], "project"));
  const blocked = await prepare(["以后天气预报用摄氏度"], [{ ...note, title: "距离" }], block(true, 0));
  assert.equal(blocked.catalog.length, 0);
});

test("learning either wording first keeps a usable subject and supports the reverse paraphrase", () => {
  for (const [left, right, validTitles] of [
    ["今后以汉语交流", "以后用中文回复", ["回复语言"]],
    ["以后花销统一记成RMB", "以后消费以人民币计", ["消费", "花销"]],
    ["以后连接超时设为60秒", "以后连接超时为1分钟", ["连接超时"]],
    ["以后答复保持简短", "以后回答简短", ["回答风格"]],
    ["以后天气预报用摄氏度", "以后气象播报按摄氏刻度", ["天气预报", "气象播报"]],
    ["以后路程按公里标注", "以后出行长度统一用千米", ["路程", "出行长度"]],
  ]) {
    for (const [first, next] of [
      [left, right],
      [right, left],
    ]) {
      const [added] = decide(plan([first], []), { op: "ADD", refs: ["S1"] });
      assert.ok(validTitles.includes(added.title), first);
      const [supported] = decide(plan([next], [{ ...note, ...added, id: "saved" }]), vote("S1"));
      assert.equal(supported?.id, "saved", first);
      assert.equal(supported.content, added.content);
      assert.equal(supported.title, added.title);
    }
  }
  const legacy = { ...note, title: "连接超时设", content: "以后连接超时设为60秒" };
  const [entry] = decide(plan(["以后连接超时为1分钟"], [legacy]), vote("S1"));
  assert.equal(entry.title, legacy.title);
});

test("structured paraphrases preserve the stored note in both directions", () => {
  const add = { op: "ADD", refs: ["S1"] };
  for (const [a, b, title] of [
    ["以后云端备份必须保留两周", "今后云端备份文件务必保存14日", "云端备份保留期"],
    ["以后审计日志保留二十一天", "请记住审计日志存3星期", "审计日志保留期"],
    ["今后发票一定得双面打印", "长期发票必须印在纸的正反两面", "发票打印方式"],
    ["以后国际行李必须低于八公斤", "以后国际行李重量一定要轻于8千克", "国际行李重量"],
    ["今后照片按拍摄时间降序排列", "以后相片依拍摄时刻降序排序", "照片排序"],
    ["以后通勤首选地铁", "以后通勤优先乘坐地铁", "通勤交通方式"],
    ["以后长途订票优先选靠过道座位", "以后长途买票首选靠走道的位子", "长途订票座位"],
    ["以后发版按SemVer编号", "以后发布采用SemVer", "发版版本号"],
  ]) {
    for (const [first, next] of [[a, b], [b, a]]) {
      const [added] = decide(plan([first], []), add);
      assert.equal(added?.title, title, first);
      const saved = { ...note, ...added, id: "saved" };
      const [result] = decide(plan([next], [saved]), vote("S1"));
      assert.equal(result?.id, saved.id, next);
      assert.equal(result.content, saved.content);
      assert.deepEqual(result.explicitRuns, ["r0"]);
      assert.deepEqual(decide(plan([next], [saved]), add), []);
      assert.deepEqual(decide(plan([next], [saved]), { ...vote("S1"), op: "UPDATE" }), []);
    }
  }
});

test("structural mismatch, unsupported wording and partial support never reinforce", () => {
  const backup = { ...note, title: "备份", content: "备份必须保留八天" };
  const right = "以后备份文件必须保存8日";
  for (const text of [
    "以后日志必须保留八天", "以后本地备份必须保留八天", "以后备份尽量保存八日",
    "以后备份必须保留八周", "以后备份必须保留至少八天", "以后备份不得保留八天",
    "以后备份必须保留八天仅限测试", "以后备份必须保留八天并加密", "以后备份必须保留０８天",
  ]) {
    assert.deepEqual(decide(plan([text], [backup]), vote("S1")), [], text);
    assert.deepEqual(decide(plan([right, text], [backup]), vote("S1", "S2")), [], text);
  }
  for (const [title, content, text] of [
    ["包裹", "包裹重量必须低于五公斤", "以后包裹必须不超过五千克"],
    ["行李", "行李必须轻于五千克", "以后行李重量必须低于五斤"],
    ["出差", "出差优先坐飞机", "以后出差只能乘坐飞机"],
    ["照片", "照片按大小排序", "以后照片按大小升序排列"],
    ["发布", "发布默认采用SemVer", "以后发布采用SemVer"],
    ["发布", "发布采用SemVer", "以后默认发布采用SemVer"],
    ["版本", "发版按语义化规范编号", "以后发布采用SemVer仅限主版本"],
    ["合同", "合同必须单面打印", "以后合约必须保留一天"],
    ["备份", "备份必须保留八天", "以后备份必须保存两三天"],
    ["验收", "交付前跑完测试", "以后提交之前先完成用例验证"],
  ]) assert.deepEqual(decide(plan([text], [{ ...note, title, content }]), vote("S1")), [], text);
  for (const old of [{ ...backup, kind: "decision" }, { ...backup, title: "本地备份" }])
    assert.deepEqual(decide(plan([right], [old]), vote("S1")), []);
});

test("structured aliases respect vetoes across the ready window, topic bans and distinct attributes", async () => {
  const backup = { ...note, title: "备份", content: "备份必须保留八天" };
  const right = "以后备份文件必须保存8日";
  const filler = Array.from({ length: 16 }, (_, i) => "以后报告" + i + "采用表格");
  for (const text of ["以后备份必须保留7天", "以后备份不要保存八天", "以后不要备份保留八天", "以后备份必须保留八天仅限工作日"]) {
    const p = await prepare([right, ...filler, text], [backup], new Map());
    assert.ok(!p.batch.some((m) => m.text === right), text);
  }
  for (const title of ["备份", "备份文件", "备份保留期"]) {
    const block = new Map([[memoryTopic(null, title), { permanent: true }]]);
    assert.equal(await prepare([right], [backup], block), undefined);
    assert.ok(await prepare([right], [backup], block, [], "project"));
  }
  const other = { ...backup, title: "备份文件保留期", id: "other", locked: true };
  assert.deepEqual(decide(plan([right], [backup, other]), vote("S1")), []);
  const p = plan(["以后合同保留七天", "以后合同双面打印"], []);
  const added = decide(p, ...["S1", "S2"].map((id) => ({ op: "ADD", refs: [id] })));
  assert.deepEqual(added.map((entry) => entry.title), ["合同保留期", "合同打印方式"]);
});

test("attribute titles allow complete matches only and stay subject to forgetting", async () => {
  for (const [title, content, right, wrong] of [
    ["重量上限", "包裹重量必须低于六公斤", "以后包裹一定要轻于6千克", "以后包裹一定要不超过6千克"],
    ["座位偏好", "国际订票首选靠窗座位", "以后国际买票优先选窗边位子", "以后国内买票优先选窗边位子"],
    ["打印约定", "报告必须单面打印", "以后报告务必印在纸的单面", "以后报告尽量印在纸的单面"],
    ["合同保留期", "本地合同保留二周", "以后本地合约保存14日", "以后云端合约保存14日"],
  ]) {
    const old = { ...note, title, content };
    assert.equal(decide(plan([right], [old]), vote("S1"))[0]?.title, title);
    assert.deepEqual(decide(plan([wrong], [old]), vote("S1")), []);
    assert.deepEqual(decide(plan([right], [{ ...old, title: "未核对的主题" }]), vote("S1")), []);
    assert.equal(await prepare([right], [], new Map([[memoryTopic(null, title), { permanent: true }]])), undefined);
  }
});

test("whole predicates preserve bounds, counts, units, directions and subjects", async () => {
  for (const [title, content, right, wrong] of [
    ["校验", "校验失败立即终止", "以后校验不成功就马上停止", "以后校验不成功就马上重试"],
    ["出门", "出门前关灯", "以后离家之前熄灯", "以后离家之后熄灯"],
    ["日期", "日期先日再月最后年", "以后日历标注遵循DMY的次序", "以后日历标注遵循MDY的次序"],
    ["摘要", "摘要两端对齐", "以后摘要左右边界都排整齐", "以后摘要左对齐"],
    ["晨练", "晨练时长定为一小时", "以后晨练设为60分钟", "以后晨练至少60分钟"],
    ["洗床单", "每三周清洗两次床单", "以后每隔21天洗2回床单", "以后每隔21天洗一回床单"],
    ["大纲", "大纲最多四级", "以后大纲层数上限为4层", "以后大纲层数下限为4层"],
    ["封面", "封面宽高相等", "以后封面宽高比为1比1", "以后海报宽高比为1比1"],
    ["照片", "照片采用PNG", "以后相片存成便携式网络图形格式", "以后相片存成JPEG格式"],
    ["讲义", "讲义使用竖版", "以后讲义按高大于宽排布", "以后讲义按宽大于高排布"],
    ["工单", "工单按后进先出处理", "以后工单依LIFO规则管理", "以后工单依FIFO规则管理"],
  ]) {
    const old = { ...note, title, content };
    assert.equal(decide(plan([right], [old]), vote("S1"))[0]?.content, content);
    for (const text of [wrong, right + "仅限工作日", right.replace("以后", "以后不要")]) {
      assert.deepEqual(decide(plan([text], [old]), vote("S1")), [], text);
    }
    assert.deepEqual(decide(plan([right, wrong], [old]), vote("S1", "S2")), []);
    assert.equal(await prepare([right, right + "仅限工作日"], [old], new Map()), undefined, right);
  }
});
