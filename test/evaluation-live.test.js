import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareRequest, usageOf } from "../scripts/evaluations/relay.mjs";

test("isolation relay pins models, strips local paths, limits output and allows only suite read tools", () => {
  for (const [model, name, cap] of [
    ["deepseek-flash", "memory_search", 1600],
    ["glm-5.3-flash", "kb_read", 4096],
  ]) {
    const p = {
      model,
      stream: true,
      max_tokens: 9000,
      messages: [{ role: "system", content: "<cwd>/Users/private</cwd>" }],
      tools: ["memory_search", "kb_read", "bash", "memory_edit"].map((name) => ({ function: { name } })),
    };
    const { body, input, output } = prepareRequest(p, model);
    assert(!body.includes("/Users/"));
    assert(input > Buffer.byteLength(body));
    assert.equal(output, cap);
    assert.deepEqual(
      JSON.parse(body).tools.map((x) => x.function.name),
      [name],
    );
    assert.equal(JSON.parse(body).stream_options.include_usage, true);
    assert.throws(() => prepareRequest({ ...p, model: "other" }, model));
    assert.throws(() => prepareRequest({ ...p, messages: [{ role: "user", content: "/Users/private/" }] }, model));
  }
});
test("stream and organizer receipts require unambiguous usage before settlement", () => {
  const data = JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
  const expected = { input: 10, output: 3, tools: [] };
  assert.deepEqual(usageOf(data, false), expected);
  assert.deepEqual(usageOf("data: {}\n\ndata: " + data + "\n\ndata: [DONE]", true), expected);
  for (const raw of ["{}", data.replace("13", "15"), "not-json"]) assert.throws(() => usageOf(raw, false));
});
