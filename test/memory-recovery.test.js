import test from "node:test";
import assert from "node:assert/strict";
import { memoryStream, recoveryContext } from "../src/agent-runtime/memory-stream.js";
import { activeTools } from "../src/usage/memory.js";

const failure = "未能完成记忆查询，暂时无法确认这项约定。";
const user = { role: "user", content: "整理本次清单" };
const empty = { role: "toolResult", toolName: "memory_search", content: [{ type: "text", text: "[]" }] };

function* reply(text, stopReason = "stop", tool = false) {
  const msg = value => ({
    content: [{ type: "text", text: value }, ...(tool ? [{ type: "toolCall", name: "memory_read" }] : [])],
    stopReason, usage: { totalTokens: 33 },
  });
  yield { type: "start", partial: msg("") };
  for (const [i, delta] of Array.from(text).entries())
    yield { type: "text_delta", contentIndex: 0, delta, partial: msg(text.slice(0, i + 1)) };
  yield { type: "text_end", content: text, contentIndex: 0, partial: msg(text) };
  yield { type: "done", message: msg(text) };
}

test("only failed or empty lookups in the current turn qualify, preserving policy without tools", () => {
  const tools = [{ name: "memory_search" }];
  const context = { systemPrompt: "policy", tools, messages: [
    { role: "system", content: "scope", toolsAdded: tools }, { role: "user", content: "prior" },
    empty, user, { role: "assistant", content: [] }, empty,
  ] };
  const direct = recoveryContext(context);
  assert.deepEqual(direct.messages, [{ role: "system", content: "scope" }, user]);
  assert.match(direct.systemPrompt, /^policy/);
  assert.deepEqual(activeTools(direct), []);
  assert.deepEqual(activeTools(context), tools);
  assert.ok(recoveryContext({ messages: [user, { ...empty, toolName: "memory_read", isError: true }] }));
  for (const tail of [[], [user], [{ ...empty, toolName: "memory_edit", isError: true }],
    [{ ...empty, toolName: "bash", isError: true }, empty],
    [{ ...empty, content: [{ type: "text", text: "[1]" }] }, empty]])
    assert.equal(recoveryContext({ messages: [empty, user, ...tail] }), undefined);
});

test("parallel misses and exhausted calls allow recovery, but a hit in the same batch prevents it", () => {
  const result = value => ({ ...empty, content: [{ type: "text", text: JSON.stringify(value) }] });
  const exhausted = result({ exhausted: true, results: [] });
  const read = { ...result({ exhausted: true }), toolName: "memory_read" };
  const direct = (...tools) => recoveryContext({ messages: [user, ...tools] });
  assert.ok(direct(empty, exhausted));
  assert.ok(direct(exhausted, empty, read));
  assert.equal(direct(result([{ id: "hit" }]), exhausted), undefined);
  assert.equal(direct(empty, result({ exhausted: true, results: [1] })), undefined);
  assert.equal(direct(empty, { ...empty, content: [{ type: "text", text: "malformed" }] }), undefined);
});

test("filtered and literal lookup failures are replaced before streaming, usage counted once", async () => {
  for (const raw of ["\n<｜｜DSML｜｜ calls>private", "  " + failure]) {
    const spent = [];
    const events = await Array.fromAsync(memoryStream(reply(raw), usage => {
      spent.push(usage.totalTokens);
      return reply("按当前事实作答");
    }));
    assert.deepEqual(spent, [33]);
    assert.equal(events.filter(e => e.type === "start").length, 1);
    assert.equal(events.filter(e => e.type === "done").length, 1);
    assert.equal(events.map(e => e.delta).join(""), "按当前事实作答");
    assert.doesNotMatch(JSON.stringify(events), /DSML|private|未能完成/);
  }
});

test("no retry for useful text, tools, truncation, errors or ineligible requests", async () => {
  const never = () => assert.fail("unexpected retry");
  for (const source of [reply("已有答案<|DSML| invoke>hidden"), reply(failure + "另有正文"),
    reply(failure, "length"), reply(failure, "toolUse", true),
    [{ type: "error", error: { content: [], stopReason: "aborted" } }]]) {
    const result = await Array.fromAsync(memoryStream(source, never));
    assert.ok(result.length);
  }
  assert.equal((await Array.fromAsync(memoryStream(reply(failure)))).at(-1).message.content[0].text, failure);
});

test("direct recovery is bounded, filters the retry and cannot execute a tool", async () => {
  let calls = 0;
  const result = await Array.fromAsync(memoryStream(reply(failure), () => {
    calls++;
    return reply("<|DSML| invoke>hidden");
  }));
  assert.equal(calls, 1);
  assert.equal(result.at(-1).message.content[0].text, failure);
  assert.doesNotMatch(JSON.stringify(result), /DSML|hidden/);
  await assert.rejects(Array.fromAsync(memoryStream(reply(failure), () => reply("", "toolUse", true))), /Unexpected tool/);
});
