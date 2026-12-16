// Workers have synthetic credentials only. All model requests pass through one metered loopback relay.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const send = globalThis.fetch,
  relay = new URL(process.env.EVAL_RELAY);
assert.equal(relay.hostname, "127.0.0.1");
const memory = process.env.EVAL_SUITE === "memory";
const agent = process.env.EVAL_SUITE === "agent";
assert(memory || agent || process.env.EVAL_SUITE === "knowledge");
globalThis.fetch = async (url, opts) => {
  const req = new Request(url, opts);
  assert.equal(
    req.url,
    memory || agent
      ? "https://api.deepseek.com/chat/completions"
      : "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions",
  );
  if (agent) {
    assert.equal(req.headers.get("authorization"), "Bearer sandbox-w8");
    assert(/^W0[1-3]$/.test(process.env.H));
    return send(relay, {
      method: "POST",
      redirect: "error",
      signal: req.signal,
      headers: { "content-type": "application/json", "x-item": process.env.H },
      body: await req.text(),
    });
  }
  const match = /^Bearer sandbox-(\d\d-(?:basic|semantic)|glm)$/.exec(req.headers.get("authorization") ?? "");
  assert.ok(match && memory === (match[1] !== "glm"));
  const item = memory ? match[1] : readFileSync(process.env.OUT + "/current", "utf8");
  return send(relay, {
    method: "POST",
    redirect: "error",
    signal: req.signal,
    headers: { "content-type": "application/json", "x-item": item },
    body: await req.text(),
  });
};
