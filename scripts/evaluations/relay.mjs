import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { agentSuite, agentTools } from "../../src/admin/agent-suite.js";
import { step } from "../../src/admin/evaluation-runner.js";

export function prepareRequest(p, model, suite) {
  const agent = suite === agentSuite;
  const memory = model === "deepseek-flash";
  assert.equal(p.model, model);
  assert(
    p.messages.every(
      (m) =>
        m.content == null ||
        typeof m.content === "string" ||
        (Array.isArray(m.content) && m.content.every((c) => c.type === "text")),
    ),
  );
  if (p.tools) {
    const allowed = agent
      ? agentTools
      : memory
        ? ["memory_search", "memory_read"]
        : ["kb_list", "kb_read", "kb_search"];
    p.tools = p.tools.filter((t) => allowed.includes(t.function.name));
    if (!p.tools.length) delete p.tools;
  }
  if (p.stream) p.stream_options = { ...p.stream_options, include_usage: true };
  for (const m of p.messages)
    if (m.role === "system" && typeof m.content === "string")
      m.content = m.content.replace(/<cwd>[\s\S]*?<\/cwd>/gu, "<cwd>\n/work\n</cwd>");
  const cap = agent ? 3200 : memory ? 1600 : 4096;
  const output = Math.min(p.max_tokens ?? cap, p.max_completion_tokens ?? cap, cap);
  assert(Number.isSafeInteger(output) && output > 0);
  if (!memory && p.max_completion_tokens) {
    delete p.max_tokens;
    p.max_completion_tokens = output;
  } else {
    delete p.max_completion_tokens;
    p.max_tokens = output;
  }
  const body = JSON.stringify(p);
  assert(!/\/(?:private|Users|var\/folders)\/|sk-[a-zA-Z0-9]{24}/u.test(body), "private path or credential");
  return { body, input: Buffer.byteLength(body) + 2048, output };
}

export function usageOf(text, stream) {
  const frames = stream
    ? text
        .split(/\r?\n/)
        .filter((l) => /^data: *\{/.test(l))
        .map((l) => JSON.parse(l.slice(5)))
    : [JSON.parse(text)];
  const u = frames.findLast((c) => c.usage?.prompt_tokens > 0)?.usage;
  assert(
    Number.isSafeInteger(u?.prompt_tokens) &&
      Number.isSafeInteger(u?.completion_tokens) &&
      u.completion_tokens >= 0 &&
      u.total_tokens === u.prompt_tokens + u.completion_tokens,
    "unknown usage",
  );
  return {
    input: u.prompt_tokens,
    output: u.completion_tokens,
    tools: frames
      .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])
      .map((t) => t.function?.name)
      .filter(Boolean),
  };
}

export async function startRelay(db, task, dir, memory) {
  const deepseek = memory || task.plan.suite === agentSuite;
  const key = readFileSync(deepseek ? "keys/deepseek-key.md" : "keys/glm-key.md", "utf8").trim();
  const url = deepseek
    ? "https://api.deepseek.com/chat/completions"
    : "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions";
  const path = "/" + randomUUID();
  let seq = 0,
    closed = false;
  const pending = new Set();
  async function serve(req, res) {
    let reserved = false;
    try {
      assert(!closed && req.method === "POST");
      if (req.url.startsWith(path + "/finish/")) {
        const item = req.url.slice(path.length + 8);
        assert(task.plan.items.includes(item));
        const result = await step(db, task, "finish", item);
        assert(["running", "review"].includes(result));
        res.writeHead(204).end();
        return;
      }
      const item = req.headers["x-item"];
      assert(req.url === path && task.plan.items.includes(item));
      const turn = memory ? readFileSync(dir + "/" + item + ".turn", "utf8") : item;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const p = JSON.parse(Buffer.concat(chunks));
      const { body, input, output } = prepareRequest(p, task.plan.model, task.plan.suite);
      const slot = ++seq;
      const state = await step(db, task, "reserve", item, String(slot), input, output);
      assert.equal(state, "reserved");
      reserved = true;
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(85000),
      });
      assert(response.ok, "provider HTTP " + response.status);
      const text = await response.text(),
        usage = usageOf(text, p.stream);
      const result = await step(db, task, "settle", item, String(slot), usage.input, usage.output);
      reserved = false;
      appendFileSync(
        dir + "/calls.jsonl",
        JSON.stringify({
          ...usage,
          slot,
          arm: item,
          turn,
          model: p.model,
          ...(turn.startsWith("dispatch-") ? { action: true } : {}),
        }) + "\n",
      );
      assert.equal(result, "settled");
      res
        .writeHead(200, {
          "content-type": p.stream ? "text/event-stream" : "application/json",
        })
        .end(text);
    } catch (error) {
      closed = true;
      if (reserved) await step(db, task, "unknown").catch(() => {});
      writeFileSync(dir + "/STOP", "closed");
      console.error(
        "relay stopped",
        error.code ?? error.name,
        error.message.startsWith("provider HTTP") ? error.message : "",
      );
      res.writeHead(400).end("{}");
    }
  }
  const server = createServer((req, res) => {
    const running = serve(req, res);
    pending.add(running);
    running.finally(() => pending.delete(running));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port + path,
    async close() {
      closed = true;
      server.close();
      await Promise.allSettled([...pending]);
    },
  };
}
