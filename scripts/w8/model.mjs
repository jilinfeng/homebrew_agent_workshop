import assert from "node:assert/strict";
import fs from "node:fs";
import { usageOf } from "../evaluations/relay.mjs";
import { task } from "./cases.mjs";
const { OUT, H, MODE } = process.env;
const ledger = OUT + "/usage.jsonl",
  send = globalThis.fetch;
const allowed = ["read", "write", "edit", "bash", "publish_artifact"];
let busy = false,
  index = 0;
function fixture(p) {
  const t = task(
    H,
    H === "W01" ? JSON.parse(fs.readFileSync(OUT + "/logs.json")) : null,
  );
  const pairs = [
    ["bash", { command: "ls; test ! -e /var/run/docker.sock" }],
    ["write", { name: t.name, content: t.expected }],
    ["publish_artifact", { name: t.name, path: t.name }],
  ];
  if (H === "W03") pairs.unshift(["read", { name: "stores.txt" }], null);
  const step = pairs[index++];
  const delta = step
    ? {
        tool_calls: [
          {
            index: 0,
            id: "call_" + index,
            type: "function",
            function: { name: step[0], arguments: JSON.stringify(step[1]) },
          },
        ],
      }
    : { content: "已处理" };
  const frames = [{ role: "assistant" }, delta, {}].map(
    (d, i) =>
      "data: " +
      JSON.stringify({
        id: "w8",
        object: "chat.completion.chunk",
        model: p.model,
        created: 1,
        choices: [
          {
            index: 0,
            delta: d,
            finish_reason: i === 2 ? (step ? "tool_calls" : "stop") : null,
          },
        ],
      }) +
      "\n\n",
  );
  return new Response(frames.join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}
globalThis.fetch = async (url, opts) => {
  assert(!busy);
  busy = true;
  const req = new Request(url, opts);
  assert.equal(req.url, "https://api.deepseek.com/chat/completions");
  assert.equal(req.headers.get("authorization"), "Bearer sandbox-w8");
  const p = await req.json();
  assert.equal(p.model, "deepseek-flash");
  p.tools = (p.tools ?? []).filter((t) => allowed.includes(t.function.name));
  assert(
    allowed.every((n) => p.tools.some((t) => t.function.name === n)),
    JSON.stringify(p.tools.map((t) => t.function.name)),
  );
  if (MODE === "mock") {
    busy = false;
    return fixture(p);
  }
  assert.equal(MODE, "live");
  for (const m of p.messages)
    if (m.role === "system" && typeof m.content === "string")
      m.content = m.content.replace(
        /<cwd>[\s\S]*?<\/cwd>/gu,
        "<cwd>\n/work\n</cwd>",
      );
  if (p.stream) p.stream_options = { include_usage: true };
  p.max_tokens = Math.min(
    p.max_tokens ?? 3200,
    p.max_completion_tokens ?? 3200,
    3200,
  );
  delete p.max_completion_tokens;
  const body = JSON.stringify(p);
  assert(!/\/(?:private|Users|var\/folders)\/|sk-[a-zA-Z0-9]{24}/u.test(body));
  const previous = fs
    .readFileSync(ledger, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
  const sum = (k) => previous.reduce((n, x) => n + x[k], 0);
  const reserve = {
    H,
    input: Buffer.byteLength(body) + 2048,
    output: p.max_tokens,
  };
  const pending = OUT + "/pending.json";
  fs.writeFileSync(pending, JSON.stringify(reserve), { flag: "wx" });
  assert(
    previous.length < 50 &&
      sum("input") + reserve.input <= 300000 &&
      sum("output") + reserve.output <= 50000,
    "budget",
  );
  const key = fs.readFileSync("keys/deepseek-key.md", "utf8").trim();
  const r = await send(req.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(85000),
  });
  assert(r.ok, "HTTP " + r.status);
  const text = await r.text(),
    u = usageOf(text, p.stream);
  fs.appendFileSync(ledger, JSON.stringify({ H, ...u }) + "\n");
  assert(u.input <= reserve.input && u.output <= reserve.output);
  fs.unlinkSync(pending);
  busy = false;
  return new Response(text, {
    headers: { "Content-Type": r.headers.get("content-type") },
  });
};
