import test from "node:test";
import assert from "node:assert/strict";
import { frameMatch, openFrame } from "../src/capabilities/memory-nli.js";
import { compareClaims, parseClaim } from "../src/capabilities/memory-claims.js";
import { semanticGroups, semanticRequest, semanticActions } from "../src/capabilities/memory-semantic.js";
import { memorySelection } from "../src/capabilities/memory-runtime.js";
import { searchMemories } from "../src/capabilities/memory.js";

const note = (title, content, id = title) => ({
  id,
  title,
  content,
  summary: content,
  kind: "preference",
  revision: 1,
  sourceRun: "prior",
  locked: false,
});
test("open subject alignment is symmetric and never authorizes a write", () => {
  const item = note("演示文稿", "演示文稿必须附上讲解稿");
  const text = "今后幻灯片务必配上解说词";
  const other = note("动画", "动画必须配上解说词");
  const rows = Array.from({ length: 95 }, (_, i) =>
    note("资料" + i, "资料" + i + "必须配上解说词".repeat(5))
  );
  const entries = semanticGroups([{ prompt: text, run_id: "b", created_at: new Date() }], null);
  for (const notes of [
    [...rows, other, item],
    [item, other, ...rows.toReversed()],
  ]) {
    const choices = searchMemories(notes, text, true, new Map([[other.id, 1]]));
    assert.equal(choices[0], item);
    assert.ok(!choices.includes(other));
    const plan = semanticRequest("qwen", "test", entries, notes);
    assert.ok(plan.catalog.find((m) => m.note === item).full);
    assert.ok(plan.catalog.some((m) => !m.full));
    assert.deepEqual(
      semanticActions(
        {
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              actions: [{ op: "REINFORCE", refs: ["S1"], target: "M" + (notes.indexOf(item) + 1) }],
            }),
          },
        },
        plan
      ),
      []
    );
  }
});
test("word boundaries do not relax timing, scope or modality", () => {
  const a = openFrame("摘要必须当天提交");
  assert.equal(frameMatch(a, openFrame("摘要务必当日提交")), 1);
  for (const b of [
    "摘要必须次日提交",
    "摘要必须提交",
    "摘要尽量当天提交",
    "摘要必须当天下发重要通知",
    "概要必须当天提交",
  ])
    assert.equal(frameMatch(a, openFrame(b)), -1, b);
  for (const b of ["摘要必须当有空时提交", "摘要必须要提交", "摘要必须当天或次日提交", "便当必须周末购买"])
    assert.equal(openFrame(b), undefined, b);
  assert.ok(openFrame("便当必须附带汤匙"));
});
test("alias follow-ups respect strength and explicit ownership", () => {
  const hard = note("演示文稿", "演示文稿必须保留注释");
  const soft = note("演示文稿", "演示文稿最好附带索引", "soft");
  for (const items of [
    [hard, soft],
    [soft, hard],
  ]) {
    const ids = (q) => memorySelection(items, q).refs.map((r) => r.id);
    assert.deepEqual(ids("幻灯片的非强制建议"), [soft.id]);
    assert.deepEqual(ids("幻灯片的硬性要求"), [hard.id]);
    assert.deepEqual(ids("幻灯片有何影响"), []);
    assert.deepEqual(ids("我给幻灯片定的硬性要求有何影响"), [hard.id]);
  }
});
test("closed predicates preserve qualifiers and separate completed tasks", () => {
  for (const [a, b, c] of [
    ["插图保持原始比例", "配图保留原来的宽高比", "配图最好保留原来的宽高比"],
    ["周报列出待办事项", "周报记录尚未完成的工作", "周报列出已完成的事项"],
    ["变量名统一用大写字母", "变量名称全用大写字母", "变量名称默认用大写字母"],
    ["午睡时长设定为半小时", "中午小憩设成30分钟", "中午小憩设成31分钟"],
    ["买书尽可能去实体店", "购书时尽量去线下门店", "购书时必须去线下门店"],
  ]) {
    assert.equal(compareClaims(parseClaim(a), parseClaim(b)), "equivalent", a);
    assert.notEqual(compareClaims(parseClaim(a), parseClaim(c)), "equivalent", c);
  }
});

test("opposite events sharing a subject and date cannot reach open verification", () => {
  const subject = "借阅单";
  const old = note(subject, "借阅单必须记录借出日期");
  const prompt = "以后借阅单务必写明归还的日子";
  assert.deepEqual(searchMemories([old], prompt, true, new Map([[old.id, 1]])), []);
  for (const [a, b] of [
    ["借出", "归还"],
    ["借入", "借出"],
    ["入库", "出库"],
    ["退房", "入住"],
    ["转入", "转出"],
    ["启程", "抵达"],
    ["发货", "收货"],
    ["生效", "失效"],
    ["签收", "寄出"],
  ]) {
    const statement = (event) => openFrame("记录表必须标明" + event + "日期");
    assert.equal(frameMatch(statement(a), statement(b)), -1);
    assert.equal(frameMatch(statement(b), statement(a)), -1);
  }
  assert.equal(frameMatch(openFrame("登记单必须写明归还日期"), openFrame("登记单务必注明交还的日子")), 1);
});

test("interrogatives use subject recall and are never open statements", () => {
  const a = note("页脚", "页脚务必注明出处");
  const b = note("页眉", "页眉务必注明出处");
  for (const q of ["页脚注明什么", "页面底端需要写明哪些内容", "页脚必须写明什么", "页脚注明出处吗"]) {
    assert.equal(openFrame(q), undefined);
    assert.equal(memorySelection([b, a], q).refs[0]?.id, a.id, q);
  }
  assert.ok(openFrame("页脚必须注明出处"));
});
