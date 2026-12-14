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
