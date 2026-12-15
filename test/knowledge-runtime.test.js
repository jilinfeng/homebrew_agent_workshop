import { test } from "node:test";
import assert from "node:assert/strict";
import { validateAnswer } from "../src/knowledge/runtime.js";
import { sectionMatch } from "../src/knowledge/query.js";
import { fuse, unreadHits } from "../src/knowledge/retrieve.js";
import { captureScope } from "../src/knowledge/scope.js";

test("only current, issued evidence codes may be cited", () => {
  const state = { supplemented: true, evidence: { K1: { ordinal: 0 }, K2: { ordinal: 1 } } };
  const valid = validateAnswer("原文 [K2]", state, true);
  assert.deepEqual(
    valid.refs.map((r) => r.cited),
    [false, true]
  );
  for (const text of ["结论", "结论 [K1] [K3]", "[K1](file:///private)", "[K1] https://example.test"]) {
    const invalid = validateAnswer(text, state, true);
    assert.match(invalid.answer, /资料不足/);
    assert.ok(invalid.refs.every((r) => !r.cited));
  }
  assert.match(validateAnswer("[K1]", { ...state, supplemented: false }, true).answer, /资料不足/);
});

test("supplement can surface unchosen documents without displacing the first raw hit", () => {
  const hit = (v, ordinal, score) => ({ document_id: v, revision_id: v, ordinal, score });
  const base = Array.from({ length: 20 }, (_, i) => hit(String(i % 5), i, 1 - i / 100));
  const extra = [hit("missing", 2, 1), ...base.slice(2)];
  const result = fuse(base, extra, ["2", "3", "4"]);
  assert.equal(result.length, 7);
  assert.ok(result.some((r) => r.ordinal === 0));
  assert.ok(result.some((r) => r.document_id === "missing"));
  for (const r of result) assert.ok(result.filter((x) => x.document_id === r.document_id).length <= 3);
});
test("temporary sessions default to no scope and invalid explicit selections fail closed", async () => {
  assert.equal(await captureScope(null, null, { temporary: true }, "qwen"), null);
  await assert.rejects(captureScope(null, null, {}, "qwen", { mode: "only", ids: [] }), /knowledgeSourceUnavailable/);
});

test("a requested exception in another document survives a crowded main-rule ranking", () => {
  const hit = i => ({ document_id: String(i), revision_id: String(i), ordinal: 0, score: 1 - i / 20 });
  const main = Array.from({ length: 8 }, (_,i) => hit(i));
  const exception = { ...hit(8), exception: true };
  const rows = fuse([...main, exception], main, ["0","1","2"]);
  assert.ok(rows.length <= 7);
  assert.ok(rows.some(r => r.document_id === "0"));
  assert.ok(rows.some(r => r.document_id === "8"));
});

test("normalize grouped evidence codes without accepting an invented reference or link", () => {
  const state = { supplemented: true, evidence: { K1: {}, K2: {} } };
  for (const text of ["内容【K1、K2】", "内容[K1, K2]", "内容[ K1 ][k2]"]) {
    const result = validateAnswer(text, state, true);
    assert.equal(result.answer, "内容[K1][K2]");
    assert.ok(result.refs.every(r => r.cited));
  }
  for (const text of ["内容[K1, K3]", "内容【K1、K2】(url)", "内容[K1] [K2, K999]"]) {
    assert.match(validateAnswer(text, state, true).answer, /资料不足/);
  }
});

test("two selected documents retain evidence when raw scores favour one source", () => {
  const hit = (id, score, ordinal = 0) => ({ document_id: id, revision_id: id, ordinal, score });
  const rows = [hit("primary",1),hit("primary",.99,1), ...["a","b","c","d","e"].map(id => hit(id,.95)), hit("secondary",.15)];
  const result = fuse(rows, rows, ["primary","secondary"]);
  assert.ok(result.some(r => r.document_id === "primary"));
  assert.ok(result.some(r => r.document_id === "secondary"));
  assert.ok(result.length <= 7);
});

test("section focus finds an inner heading beyond the top hits without guessing its ordinal", () => {
  const hit = (id, ordinal, section = false) => ({ collection_id:"lib", revision_id:id, document_id:id, ordinal, score:1/(ordinal+1), section });
  const higher = Array.from({ length:10 }, (_,i) => hit("guide", i));
  const section = hit("guide", 40, true);
  const result = fuse(higher, [...higher, section]);
  assert.ok(result.some(row => row.ordinal === 40));
  assert.ok(result.length <= 3);
  assert.deepEqual(unreadHits([...higher, section, hit("second",0), hit("third",0), hit("fourth",0)], [higher[0]]),
    [section, hit("second",0), hit("third",0)]);
  assert.deepEqual(unreadHits([section, hit("second",0)], [section], "guide"), []);
  assert.ok(sectionMatch("运输 / 退费 {#refund}", "运输 退费"));
  assert.ok(!sectionMatch("运输 / 退费 / 说明", "退费"));
  assert.ok(!sectionMatch("运输 / 退费 {#refund}", "refund"));
});

test("a title match cannot replace a stronger passage in the same file", () => {
  assert.equal(sectionMatch("Getting Started", "getting started"), false);
  assert.equal(sectionMatch("Getter %{#getters}%", "getter 参数"), false);
  const hit = (id, ordinal, score) => ({ document_id: id, revision_id: id, ordinal, score });
  const raw = Array.from({ length: 8 }, (_, i) => hit(String(i), 0, 1));
  const best = hit("guide", 1, .9);
  const section = { ...hit("guide", 2, .5), section: true };
  const chosen = fuse(raw, [best, section]);
  assert.deepEqual(chosen.filter(r => r.document_id === "guide").map(r => r.ordinal), [1, 2]);
});

test("multi-document retrieval preserves close alternatives under the seven block limit", () => {
  const hit = (id, ordinal, score) => ({ document_id: id, revision_id: id, ordinal, score });
  const raw = Array.from({ length: 7 }, (_, i) => hit(String(i), 0, 1));
  const rows = fuse([...raw, hit("manual", 3, .5), hit("manual", 2, .49), hit("manual", 4, .48)], raw, ["0", "manual"]);
  assert.equal(rows.length, 7);
  assert.deepEqual(rows.filter(r => r.document_id === "manual").map(r => r.ordinal), [3, 2]);
});

test("a comparison includes both section openings even if a later example ranks first", () => {
  const leaf = "条款 / 退款";
  assert.ok(sectionMatch(leaf, "改签 退款", "条款 / 改签"));
  assert.ok(!sectionMatch(leaf, "改签 退款", leaf));
  const hit = (id, ordinal, score, section = false) =>
    ({ document_id: id, revision_id: id, ordinal, score, section });
  const raw = Array.from({ length: 8 }, (_, i) => hit(String(i), 0, 1));
  const extra = [hit("terms", 18, 1), hit("terms", 2, .5, true), hit("terms", 14, .4, true)];
  const result = fuse(raw, extra, ["1"]);
  assert.equal(result.length, 7);
  assert.deepEqual(result.filter(row => row.document_id === "terms").map(row => row.ordinal), [18, 2, 14]);
});

test("a highly ranked example keeps the opening rule even without a document boost", () => {
  const hit = (id, ordinal, score) => ({ document_id: id, revision_id: id, ordinal, score });
  const example = { ...hit("guide", 8, 1), followsOpening: true };
  const other = Array.from({ length: 7 }, (_, i) => hit(String(i), 0, .95));
  const result = fuse([example, ...other], [example, ...other, hit("guide", 7, .3)]);
  assert.deepEqual(result.filter(row => row.document_id === "guide").map(row => row.ordinal), [8, 7]);
  const alternatives = [hit("1", 0, .6), hit("1", 1, .59), hit("2", 0, .6), hit("2", 1, .59), hit("3", 0, .6)];
  const crowded = fuse([example, ...alternatives], [example, ...alternatives, hit("guide", 7, .3),
    { ...hit("extra", 1, .2), section: true }], ["1", "2", "3"]);
  assert.ok(!crowded.some(row => row.document_id === "guide" && row.ordinal === 7));
  assert.ok(result.length <= 7);
});

test("strict answers cannot turn missing evidence into a universal negative", () => {
  const state = { supplemented: true, evidence: { K1: {}, K2: {} } };
  const excerpts = new Map([["K1", "每次调用返回一个句柄。"], ["K2", "试用包没有数量上限。"]]);
  for (const text of [
    "官方文档中**没有规定**调用次数 [K1]。所查片段未能证实。",
    "未查到上限 [K1]。可以调用任意多次。",
    "没有这样的规定。[K1]",
    "文档中不存在关于次数的规定 [K1]。",
    "所查片段未能证实。官方文档只描述了用途 [K1]，并未给出任何长度限制。",
    "知识库中没有这一信息。[K1]",
    "试用包没有数量上限 [K1]。",
    "There is no limit on calls [K1].",
    "The documentation does not specify a limit [K1].",
  ]) {
    const result = validateAnswer(text, state, true, "zh-CN", excerpts);
    assert.match(result.answer, /所查片段.*资料不足/u, text);
    assert.ok(result.refs.every(r => !r.cited));
  }
  for (const text of ["试用包没有数量上限 [K2]。", "没有找到上限。每次调用返回一个句柄 [K1]。",
    "用户没有登录时返回首页 [K1]。", "The retrieved excerpts do not establish a limit [K1]."]) {
    assert.equal(validateAnswer(text, state, true, "zh-CN", excerpts).answer, text);
  }
  const mixed = "没有这样的规定 [K1]。";
  assert.equal(validateAnswer(mixed, state, false, "zh-CN", excerpts).answer, mixed);
});

test("keep an independently cited fact only for a trailing documentation aside", () => {
  const state = { supplemented:true, evidence:{K1:{},K2:{}} };
  const passages = new Map([["K1","路由字段从父到子非递归合并。"]]);
  const fact = "路由字段从父到子非递归合并 [K1]。";
  const aside = "文档未说明更深层的合并行为。";
  const check = text => validateAnswer(text,state,true,"zh",passages);
  assert.equal(check(fact + aside).answer,fact);
  assert.deepEqual(check(fact + aside).refs.map(r=>r.cited),[true,false]);
  for (const answer of [
    fact+"文档未说明版本限制。",fact+"文档未说明特殊例外。",fact+"官方没有规定限制。",
    "路由字段允许合并 500 次 [K1]。"+aside, "仅在登录时"+fact+aside,
    fact.replace("K1","K3")+aside, fact.replace("K1","K2")+aside, fact+aside+"[K7]",
    "无关结论 [K1]。"+aside, fact+"https://example.test "+aside, aside,
  ]) {
    const result = check(answer);
    assert.match(result.answer,/资料不足/,answer);
    assert.ok(result.refs.every(r=>!r.cited));
  }
});

test("comparison reserves a matching neighbour without crowding out chosen sources", async () => {
  const { comparisonScope } = await import("../src/knowledge/query.js");
  assert.ok(comparisonScope("单个条目在版本变化前后", "指南 / 获取条目"));
  assert.ok(!comparisonScope("单个条目在版本变化前后", "指南 / 列表条目"));
  assert.ok(!comparisonScope("多个条目在版本变化前后", "指南 / 单个条目"));
  assert.ok(!comparisonScope("从哪个版本开始支持？", "指南 / 获取条目"));
  assert.ok(!comparisonScope("如何访问条目", "指南 / 获取条目"));
  const hit = (id,n,score) => ({collection_id:"a",document_id:id,revision_id:id,ordinal:n,score});
  const top = {...hit("guide",5,1),compareNext:true};
  const side = hit("guide",6,.05);
  const base = [top,...Array.from({length:8},(_,i)=>hit(String(i),i,.9-i*.01))];
  const result = fuse(base,[top,side],["5","6","7"]);
  assert.ok(result.some(r=>r.document_id==="guide" && r.ordinal===6));
  assert.ok(["5","6","7"].every(id=>result.some(r=>r.document_id===id)));
  assert.ok(result.length <= 7);
  assert.ok(!fuse(base,[top,{...side, ordinal:8}],["5","6","7"]).some(r=>r.ordinal===6 && r.document_id==="guide"));
});
