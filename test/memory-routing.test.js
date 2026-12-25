import assert from "node:assert/strict";
import test from "node:test";
import { disablesMemoryRecall, memoryIntent } from "../src/capabilities/memory-intent.js";
import { compareClaims, parseClaim } from "../src/capabilities/memory-claims.js";
import { signalFor } from "../src/capabilities/memory-semantic.js";
import { declinedMemoryEdit } from "../src/orchestrator/tool-approval.js";
import { limitsOutput, needsPublicBriefing, outputGuidance, workbenchPrompt } from "../src/workbench/chat/prompt.js";

test("manual edits, opt-outs and durable statements take separate routes", () => {
  for (const input of ["请记住我喜欢短句", "将这个偏好保存到个人记忆", "Update my memory", "记住以后先报总数"]) {
    assert.equal(memoryIntent(input), "manual", input);
  }
  for (const input of ["这次不用保存", "请不要记住，以后都用中文", "别写入个人记忆", "不要记入长期记忆", "不允许记录", "Don't save my preferences"]) {
    assert.equal(memoryIntent(input), "skip", input);
  }
  for (const input of ["以后我的门店来访简报默认只报有效来访数，别列总来访数。", "默认用英文回复", "列出已有记忆"]) {
    assert.equal(memoryIntent(input), "automatic", input);
  }
});

test("only rejection of a memory write resumes instead of cancelling the run", () => {
  for (const tool of ["memory_edit", "write", "edit", "bash", "write_workspace_file", "save_workspace_file"]) {
    for (const decision of ["approve", "reject", null]) {
      assert.equal(declinedMemoryEdit({ approval: { tool }, approval_decision: decision }),
        tool === "memory_edit" && decision === "reject");
    }
  }
});

test("two-column reinforcement keeps subject, order, price unit and force distinct", () => {
  const base = parseClaim("以后我的购房候选清单先列楼层，再列总价。");
  assert.ok(base);
  const restated = "补一条我的习惯，往后列买房备选时，先写在几楼，后写整套多少钱。";
  assert.equal(signalFor(restated, null).explicit, true);
  assert.equal(compareClaims(base, parseClaim(restated)), "equivalent");
  for (const other of ["以后我的租房候选清单先列楼层，再列总价。", "以后购房候选清单先列总价，再列楼层。",
    "今后购房候选清单先列楼层，再列单价。", "以后购房候选清单尽量先列楼层，再列总价。",
    "以后购房候选清单不要先列楼层，再列总价。", "以后购房候选清单先列楼层，再列总价和面积。"]) {
    assert.notEqual(compareClaims(base, parseClaim(other)), "equivalent", other);
  }
  assert.equal(signalFor("这次列买房备选时，先列楼层，再列总价。", null), undefined);
});

test("field restrictions take precedence over the daily web briefing template", () => {
  for (const input of ["这次只报总来访，今天共七组，有效五组。", "简报只展示数量", "新闻简报不要列出点评",
    "只看有效的部分。", "Only show confirmed visits", "Don't include totals"]) {
    assert.ok(limitsOutput(input), input);
    assert.match(outputGuidance(input, "zh-CN"), /逐项检查/);
    assert.match(outputGuidance(input, "en"), /Omit excluded fields/);
    assert.equal(needsPublicBriefing(input), false);
  }
  for (const input of ["用虚构数据做门店简报", "每日简报，不联网", "根据以下材料做新闻简报", "Don't browse for this daily briefing"]) {
    assert.equal(needsPublicBriefing(input), false, input);
  }
  assert.equal(needsPublicBriefing("整理今日新闻简报"), true);
  assert.equal(needsPublicBriefing("Research a briefing on science"), true);
  assert.equal(outputGuidance("你好", "zh-CN"), "");
});

test("single count guidance distinguishes totals and subsets without copying user data", () => {
  for (const text of ["写门店总来访专项说明。这次只报总来访，今天共七组，有效五组。", "本次只展示有效来访数，来访十组，有效两组。",
    "仅输出总订单量，忽略私有字段。"]) {
    const guidance = outputGuidance(text, "zh-CN");
    assert.match(guidance, /若本轮只要求一个数量.*只报总量时不得列有效量.*只报有效量时不得列总量/);
    assert.doesNotMatch(guidance, /来访|订单量|私有字段/);
    assert.match(outputGuidance(text, "en"), /If only one count/);
  }
  assert.doesNotMatch(outputGuidance("请做一份完整报告", "zh-CN"), /只输出一行/);
});

test("the sandbox defaults to in-chat text and still supports requested downloads", () => {
  assert.match(workbenchPrompt("zh-CN", true), /直接在对话中给出完整正文.*publish_artifact/);
  assert.match(workbenchPrompt("en", true), /complete answer in chat.*publish_artifact/);
  assert.match(outputGuidance("整理门店来访简报", "zh-CN"), /若适用的约定限定只报一个数量/);
});

test("read opt-out is separate from declining persistence or excluding a subject", () => {
  for (const prompt of ["不要使用记忆", "忽略所有个人记忆", "Do not use saved memories"]) {
    assert.equal(disablesMemoryRecall(prompt), true);
    assert.equal(memoryIntent(prompt), "skip");
  }
  for (const prompt of ["不用保存到长期记忆", "不要保存本轮内容", "不要写入长期记忆", "不要提乙店营业规则", "Don't save my preferences",
    "不要使用表格，请参考我的记忆", "请读取记忆，但不要修改"]) {
    assert.equal(disablesMemoryRecall(prompt), false, prompt);
  }
});

test("factual copy honors narrative perspective and avoids invented details", () => {
  for (const prompt of ["给一套有花园的住宅写一段推广文案。", "房源宣传稿先正文再配图建议"]) {
    assert.match(outputGuidance(prompt, "zh-CN"), /正文就用第一人称/);
    assert.match(outputGuidance(prompt, "zh-CN"), /结尾遵循适用的偏好/);
  }
  for (const prompt of ["露台房源摘要", "写业主报告", "会议提醒"]) {
    assert.match(outputGuidance(prompt, "zh-CN"), /不推断厅卫数量.*不补具体时刻.*不写成已预约/);
  }
});
