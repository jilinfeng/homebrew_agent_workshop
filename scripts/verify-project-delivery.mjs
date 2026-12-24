// node --test scripts/verify-project-delivery.mjs (local image only).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createWorker, modelProfile } from "../src/agent-runtime/pi-session.js";
import { chatSandboxTools, closeChatSandbox } from "../src/capabilities/chat-sandbox.js";
import { workbenchPrompt } from "../src/workbench/chat/prompt.js";

function response(delta) {
  const chunks = [{ role: "assistant" }, delta, {}].map(part => ({ choices: [{
    index: 0, delta: part, finish_reason: Object.keys(part).length ? null : delta.tool_calls ? "tool_calls" : "stop",
  }] }));
  chunks.push({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 6, total_tokens: 17 } });
  return new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

test("project delivery through Pi and offline Docker", { timeout: 90000 }, async t => {
  const root = await realpath(await mkdtemp(join(process.cwd(), ".delivery-")));
  const container = "delivery-" + randomUUID();
  process.env.P3_SANDBOX_SPOOL = root;
  process.env.P1_DATA_DIR = root;
  process.env.AGENT_PROJECT_DELIVERY = "1";
  const bridge = spawn("python3", ["scripts/w8/bridge.py"], {
    env: { ...process.env, W8_CONTAINER: container, P3_RUNNER_IMAGE: process.env.P3_RUNNER_IMAGE || "sandbox-p01:arm" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(async () => {
    bridge.kill();
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    await rm(root, { recursive: true, force: true });
  });
  const client = { query: async () => ({ rows: [{ allowed: true, slot: "active", limits: {} }] }) };
  const name = "result.json";
  const check = ["read", { name, check: true }];
  const write = content => ["write", { name, content }];
  const bash = command => ["bash", { command }];
  const good = '{"total":3}';
  const verify = bash(`python3 -c 'import json; assert json.load(open("result.json"))["total"] == 3'`);
  const cases = bash(`python3 -c 'from calc import total; assert total([1,2]) == 3; assert total([]) == 0, "empty input"'`);
  const calc = value => ["write", { name: "calc.py", content: "def total(xs): return sum(xs) if xs else " + value }];
  const parsed = r => r.status === "parsed";
  const passed = r => r.exitCode === 0;
  const done = "已验证，交付完成。";
  const request = "生成 result.json，total 为 1 加 2 的和。";
  for (const [label, prompt, steps, answer] of [
    ["correct", request, [[write(good)], [check, parsed], [verify, passed]], done],
    ["missing", request, [[check, r => r.status === "missing"], [write(good)], [check, parsed], [verify, passed]], done],
    ["invalid", request, [[write("{")], [check, r => r.status === "invalid"], [write(good)],
      [check, r => parsed(r) && r.changed], [verify, passed]], done],
    ["boundary", "在 calc.py 实现 total，返回列表元素和，空列表为零。",
      [[calc("None")], [cases, r => r.exitCode !== 0 && r.stderr.text.includes("empty input")],
       [calc("0")], [cases, passed]], done],
    ["blocked", "用指定程序检查项目。", [[bash("missing_delivery_validator"), r => r.exitCode === 127]],
      "缺少指定程序，未能验证。"],
    ["chat", "一加二等于几？", [], "3"],
  ]) await t.test(label, async sub => {
    const run = { id: randomUUID(), project_id: randomUUID(), workspace_id: randomUUID(), limits: { bashSeconds: 5 } };
    const files = join(root, "projects", run.workspace_id, run.project_id, "files");
    await mkdir(files, { recursive: true });
    const signal = new AbortController().signal;
    const state = { signal };
    const tools = chatSandboxTools({ run, client, signal, sandboxState: state, timeLeft: () => 30000 });
    const requests = [];
    let failure;
    sub.mock.method(globalThis, "fetch", async (_, init) => {
      const body = JSON.parse(init.body);
      const i = requests.push(body) - 1;
      try {
        assert.ok(i <= steps.length);
        if (!i) {
          assert.match(JSON.stringify(body.messages), /边界案例/);
          assert.ok(body.tools.find(x => x.function.name === "read").function.parameters.properties.check);
        } else {
          const last = body.messages.at(-1);
          assert.equal(last.role, "tool");
          const [action, accept] = steps[i - 1];
          if (accept) assert.ok(accept(JSON.parse(last.content)), last.content);
          else assert.equal(last.content, action[1].name);
        }
        if (i === steps.length) return response({ content: answer });
        const [name, args] = steps[i][0];
        return response({ tool_calls: [{ index: 0, id: "step_" + i, type: "function",
          function: { name, arguments: JSON.stringify(args) } }] });
      } catch (error) {
        failure = error;
        return response({ content: "unexpected" });
      }
    });
    const worker = await createWorker({
      profile: { ...modelProfile("deepseek", { DEEPSEEK_API_KEY: "mock" }), baseUrl: "http://127.0.0.1:1/v1" },
      runDir: root, tools, sandboxState: state, smokeContext: false,
      systemPrompt: workbenchPrompt("zh-CN", true, run.project_id),
    });
    const { session } = await worker.openSession();
    sub.after(async () => {
      session.dispose();
      if (steps.length && bridge.exitCode === null) await closeChatSandbox(client, run.id);
    });
    await session.prompt(prompt);
    await session.waitForIdle();
    if (failure) throw failure;
    assert.equal(requests.length, steps.length + 1, session.messages.at(-1)?.errorMessage);
    assert.equal(session.messages.at(-1).content.at(-1).text, answer);
    if (prompt === request) assert.equal(await readFile(join(files, name), "utf8"), good);
  });
});
