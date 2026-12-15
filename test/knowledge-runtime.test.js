import { test } from "node:test";
import assert from "node:assert/strict";
import { validateAnswer } from "../src/knowledge/runtime.js";
import { fuse } from "../src/knowledge/retrieve.js";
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
