// Workers have synthetic credentials only. All model requests pass through one metered loopback relay.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const send = globalThis.fetch,
  relay = new URL(process.env.EVAL_RELAY);
assert.equal(relay.hostname, "127.0.0.1");
const memory = process.env.EVAL_SUITE === "memory";
globalThis.fetch = async (url, opts) => {
  const req = new Request(url, opts);
  assert.equal(
    req.url,
    memory
      ? "https://api.deepseek.com/chat/completions"
      : "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions",
  );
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
