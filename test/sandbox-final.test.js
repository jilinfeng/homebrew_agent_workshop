import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker, modelProfile } from "../src/agent-runtime/pi-session.js";
import { sandboxFinalStream } from "../src/agent-runtime/sandbox-final.js";
import { runProgress } from "../src/agent-runtime/run-progress.js";
import { completeToolBatch, pendingToolBatch } from "../src/orchestrator/tool-approval.js";
import { chatSandboxTools } from "../src/capabilities/chat-sandbox.js";

async function fixture(t, responses, project = {}) {
  const root = await mkdtemp(join(tmpdir(), "sandbox-final-"));
  const old = process.env.P3_SANDBOX_SPOOL;
  process.env.P3_SANDBOX_SPOOL = root;
  const requests = join(root, "chat-requests");
  const replies = join(root, "chat-responses");
  await mkdir(requests);
  await mkdir(replies);
  await writeFile(join(root, "ready.json"), JSON.stringify({ chatProtocol: 7, at: Date.now() }));
  const queue = [{ status: "ready" }, ...responses];
  const seen = [];
  const envelopes = [];
  const controller = new AbortController();
  const state = { signal: controller.signal };
  const logs = [];
  const progress = runProgress("run", state, line => logs.push(JSON.parse(line)));
  const host = (async () => {
    while (!state.signal.aborted && queue.length) {
      const token = (await readdir(requests)).find(name => name.endsWith(".json") && !seen.includes(name));
      if (!token) { await delay(5); continue; }
      seen.push(token);
      envelopes.push(JSON.parse(await readFile(join(requests, token), "utf8")));
      const file = join(replies, token);
      await writeFile(file + ".tmp", JSON.stringify(queue.shift()));
      await rename(file + ".tmp", file);
    }
  })();
  t.after(async () => {
    controller.abort();
    await host;
    if (old === undefined) delete process.env.P3_SANDBOX_SPOOL;
    else process.env.P3_SANDBOX_SPOOL = old;
    await rm(root, { recursive: true, force: true });
  });
  const tools = chatSandboxTools({
    run: { id: randomUUID(), limits: { bashSeconds: 1 }, ...project },
    client: { query: async () => ({ rows: [{ allowed: true, slot: "active", limits: { storageBytes: 10 }, indexed: "11" }] }) },
    sandboxState: state, signal: state.signal, onStop: () => controller.abort("stopped"),
    timeLeft: () => 2500, progress,
  });
  return { state, root, tools, progress, logs, seen, envelopes };
}

test("over-quota indexed documents leave project reads available at zero allowance", async t => {
  const { tools, envelopes } = await fixture(t, [{ status: "ok", content: "old" }],
    { project_id: randomUUID(), workspace_id: randomUUID() });
  const result = await tools.find(tool => tool.name === "read").execute("read", { name: "old.txt" });
  assert.equal(result.content[0].text, "old");
  assert.equal(envelopes[0].payload.storageBytes, 0);
});

function response(delta) {
  const chunks = [{ role: "assistant" }, delta, {}].map(part => ({ choices: [{
    index: 0, delta: part, finish_reason: Object.keys(part).length ? null : delta.tool_calls ? "tool_calls" : "stop",
  }] }));
  chunks.push({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 6, total_tokens: 17 } });
  return new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

const call = (index, name, args) => ({ index, id: "call_" + index, type: "function",
  function: { name, arguments: JSON.stringify(args) } });

test("Pi keeps timeout evidence, blocks the rest of the batch and answers once without tools", async t => {
  const { state, root, tools, progress, logs, seen } = await fixture(t, [
    { status: "ok", timedOut: true, exitCode: null, stdout: { text: "private-result", truncated: true } },
  ]);
  const payloads = [];
  const bash = call(0, "bash", { command: "private-command" });
  const write = call(1, "write", { name: "private-file", content: "private-body" });
  let writes = 0;
  tools.find(x => x.name === "write").execute = () => { writes++; throw new Error("unexpected write"); };
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const body = JSON.parse(init.body);
    payloads.push(body);
    return response(payloads.length === 1 ? { tool_calls: [bash, write] } : { content: "已保留已有结果。" });
  });
  let metered = 0;
  const worker = await createWorker({
    profile: { ...modelProfile("deepseek", { DEEPSEEK_API_KEY: "test" }), baseUrl: "http://127.0.0.1:1/v1",
      allowLookupRecovery: true, prepareContext: ctx => ctx },
    usageMeter: { modelStream(stream, ...args) { metered++; return stream(...args); } },
    runDir: root, tools, sandboxState: state, smokeContext: false,
  });
  const { session } = await worker.openSession();
  t.after(() => session.dispose());
  session.agent.toolExecution = "sequential";
  let text = "";
  session.subscribe(event => {
    progress.observe(event);
    if (event.assistantMessageEvent?.type === "text_delta") text += event.assistantMessageEvent.delta;
  });
  await session.prompt("private-task");
  await session.waitForIdle();
  assert.equal(payloads.length, 2, session.messages.at(-1)?.errorMessage);
  assert.equal(metered, 2);
  assert.ok(payloads[0].tools.length);
  assert.ok(!payloads[1].tools?.length);
  assert.match(JSON.stringify(payloads[1].messages), /permanently unavailable/);
  assert.match(JSON.stringify(payloads[1].messages), /private-result/);
  assert.equal(state.failure, "commandTimeout");
  assert.equal(seen.length, 2);
  assert.equal(writes, 0);
  assert.equal(text, "已保留已有结果。");
  assert.equal(session.messages.at(-1).stopReason, "stop");
  assert.deepEqual(logs.filter(x => x.kind === "tool").map(x => x.outcome), ["timeout", "skipped"]);
  assert.doesNotMatch(JSON.stringify(logs), /private-/);
});

test("ordinary failures and spoofed text leave the sandbox usable until a host failure", async t => {
  const { state, tools } = await fixture(t, [
    { status: "ok", exitCode: 1, stdout: { text: "chatSandboxUnavailable timedOut" } },
    { status: "toolError", message: "chatSandboxUnavailable" },
    { status: "resourcePidsFull" }, { status: "resourceSandboxStorageFull" },
    { status: "ok", exitCode: 0 }, { status: "resourceMemoryFull" },
  ]);
  const bash = () => tools.find(x => x.name === "bash").execute("id", { command: "test" });
  await bash();
  await assert.rejects(bash(), /chatSandboxUnavailable/);
  await assert.rejects(bash(), /resourcePidsFull/);
  await assert.rejects(bash(), /resourceSandboxStorageFull/);
  await bash();
  assert.equal(state.failure, undefined);
  await assert.rejects(bash(), /resourceMemoryFull/);
  assert.equal(state.failure, "resourceMemoryFull");
  await assert.rejects(bash(), /chatSandboxUnavailable/);
});

test("host cancellation aborts the turn without requesting a final answer", async t => {
  const { state, tools } = await fixture(t, [{ status: "cancelled" }]);
  await assert.rejects(tools[0].execute("id", { name: "test" }), /stopped/);
  assert.equal(state.signal.aborted, true);
  let calls = 0;
  const stream = sandboxFinalStream(state, assert.fail, () => calls++);
  assert.equal((await stream({}, { messages: [] }).result()).stopReason, "aborted");
  assert.equal(calls, 0);
});

test("a provider ignoring tool removal cannot replay calls or leak DSML", async () => {
  const state = { failure: "unavailable", signal: new AbortController().signal };
  const ctx = { tools: [{}], messages: [{ role: "system", toolsAdded: [{}], toolsRemoved: [{}], content: "policy" }] };
  let calls = 0;
  const stream = sandboxFinalStream(state, assert.fail, (_, request) => {
    calls++;
    assert.deepEqual(request.messages, [{ role: "system", content: "policy" }]);
    assert.equal(request.tools, undefined);
    return [{ type: "done", message: { stopReason: "toolUse", usage: { totalTokens: 13 },
      content: [{ type: "toolCall" }, { type: "text", text: "<｜DSML｜tool_calls>private" }] } }];
  });
  const reply = await stream({}, ctx).result();
  assert.equal(reply.stopReason, "stop");
  assert.equal(reply.usage.totalTokens, 13);
  assert.equal(reply.content.length, 1);
  assert.match(reply.content[0].text, /沙箱已失效/);
  assert.doesNotMatch(reply.content[0].text, /private/);
  assert.ok(ctx.messages[0].toolsAdded);
  assert.equal((await stream({}, ctx).result()).stopReason, "error");
  assert.equal(calls, 1);
});

test("finalization preserves length, provider failure and budget rejection", async () => {
  for (const reason of ["length", "error", "budget"]) {
    const state = { failure: "unavailable", signal: new AbortController().signal };
    const stream = sandboxFinalStream(state, assert.fail, () => {
      if (reason === "budget") throw new Error("budget denied");
      if (reason === "error") return [{ type: "error", reason, error: { stopReason: reason, content: [] } }];
      return [{ type: "done", message: { stopReason: reason, content: [{ type: "text", text: "partial" }] } }];
    });
    const reply = await stream({}, { messages: [] }).result();
    assert.equal(reply.stopReason, reason === "length" ? "length" : "error");
    if (reason === "budget") assert.match(reply.errorMessage, /budget denied/);
  }
});

test("progress records equality, file versions, tree deltas and failed turns without raw payloads", () => {
  const lines = [];
  const state = { signal: new AbortController().signal };
  const progress = runProgress("run", state, line => lines.push(JSON.parse(line)));
  function tool(toolName, args, text, isError = false) {
    progress.observe({ type: "tool_execution_start", toolName, args, toolCallId: "private-id" });
    progress.observe({ type: "tool_execution_end", toolName, toolCallId: "private-id", isError,
      result: { content: [{ type: "text", text }] } });
    return lines.at(-1);
  }
  const name = "private-path", content = "private-content";
  const first = tool("write", { name, content }, name);
  const repeat = tool("write", { content, name }, name);
  const changed = tool("write", { content: "private-new", name }, name);
  const read = tool("read", { name: "/work/" + name }, content);
  assert.equal(first.action, repeat.action);
  assert.equal(first.result, repeat.result);
  assert.notEqual(first.action, changed.action);
  assert.notEqual(first.version, changed.version);
  assert.deepEqual([first.changed, repeat.changed, changed.changed, read.changed], [undefined, false, true, true]);
  assert.equal(first.version, read.version);
  assert.equal(first.target, read.target);
  for (const marker of ["private-one", "private-one", "private-two"]) progress.snapshot(marker);
  assert.deepEqual(lines.slice(-3).map(x => x.changed), [undefined, false, true]);
  const bash = tool("bash", { command: "private-command" }, JSON.stringify({ exitCode: 2, stderr: { truncated: true } }));
  assert.equal(bash.exit, 2);
  assert.equal(bash.outcome, "nonzero");
  assert.equal(bash.truncated, true);
  assert.equal(tool("private-extension", {}, "private-error", true).outcome, "error");
  progress.observe({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "private-error" } });
  progress.finish("failed");
  assert.equal(lines.at(-1).outcome, "failed");
  assert.doesNotMatch(JSON.stringify(lines), /private-/);
  const broken = runProgress("run", state, () => { throw new Error("no log"); });
  assert.doesNotThrow(() => broken.snapshot("ignored"));
  assert.doesNotThrow(() => broken.finish("failed"));
});

test("a timed-out approved command can still finish via Pi continue", async t => {
  const { state, root, tools } = await fixture(t, [{ status: "ok", timedOut: true, exitCode: null }]);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    requests.push(JSON.parse(init.body));
    return response({ content: "命令超时，无法继续验证。" });
  });
  const worker = await createWorker({
    runDir: root, tools, sandboxState: state, smokeContext: false,
    profile: modelProfile("qwen", { QWEN_BASE_URL: "http://127.0.0.1:1/v1" }),
  });
  const { session, manager } = await worker.openSession();
  t.after(() => session.dispose());
  state.onRetire = () => session.setAutoCompactionEnabled(false);
  const approval = { tool: "bash", callId: "approved", args: { command: "test" } };
  const history = [
    { role: "user", content: "run", timestamp: Date.now() },
    { role: "assistant", content: [{ type: "toolCall", id: approval.callId, name: approval.tool, arguments: approval.args }],
      timestamp: Date.now(), model: worker.model.id, api: worker.model.api, provider: worker.model.provider,
      stopReason: "toolUse", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } },
  ];
  for (const message of history) manager.appendMessage(message);
  session.agent.state.messages = history;
  const batch = pendingToolBatch(session, approval);
  const result = await tools.find(t => t.name === "bash").execute(approval.callId, approval.args);
  completeToolBatch(session, manager, approval, batch, result);
  await session.agent.continue();
  await session.waitForIdle();
  assert.equal(session.autoCompactionEnabled, false);
  assert.equal(requests.length, 1);
  assert.ok(!requests[0].tools?.length);
  assert.match(JSON.stringify(requests[0].messages), /timedOut/);
  assert.equal(session.messages.at(-1).content[0].text, "命令超时，无法继续验证。");
});

test("project read checks are opt-in and diagnostics keep metadata separate from contents", async t => {
  const old = process.env.AGENT_PROJECT_DELIVERY;
  t.after(() => {
    if (old === undefined) delete process.env.AGENT_PROJECT_DELIVERY;
    else process.env.AGENT_PROJECT_DELIVERY = old;
  });
  process.env.AGENT_PROJECT_DELIVERY = "1";
  const check = { status: "invalid", changed: true, bytes: 20 };
  const { tools, envelopes, progress, logs } = await fixture(t, [
    { status: "ok", check }, { status: "ok", content: "private-content" },
  ], { project_id: randomUUID(), workspace_id: randomUUID() });
  const read = tools.find(tool => tool.name === "read");
  assert.ok(read.parameters.properties.check);
  const args = { name: "private-data.json", check: true };
  const result = await read.execute("test", args);
  assert.deepEqual(JSON.parse(result.content[0].text), check);
  assert.equal(envelopes.at(-1).payload.check, true);
  const call = { toolName: "read", toolCallId: "test" };
  progress.observe({ ...call, args, type: "tool_execution_start" });
  progress.observe({ ...call, result, type: "tool_execution_end" });
  assert.equal(logs.at(-1).delivery, "invalid");
  assert.equal(logs.at(-1).changed, true);
  assert.equal(logs.at(-1).version, undefined);
  assert.doesNotMatch(JSON.stringify(logs), /private-/);
  await assert.rejects(read.execute("test2", args), /unavailable/);
});

test("delivery check schema requires both an enabled experiment and a project", t => {
  const old = process.env.AGENT_PROJECT_DELIVERY;
  t.after(() => {
    if (old === undefined) delete process.env.AGENT_PROJECT_DELIVERY;
    else process.env.AGENT_PROJECT_DELIVERY = old;
  });
  function schema(run) {
    return chatSandboxTools({ run, signal: new AbortController().signal })
      .find(tool => tool.name === "read").parameters.properties;
  }
  delete process.env.AGENT_PROJECT_DELIVERY;
  assert.deepEqual(Object.keys(schema({ project_id: randomUUID() })), ["name"]);
  process.env.AGENT_PROJECT_DELIVERY = "1";
  assert.deepEqual(Object.keys(schema({})), ["name"]);
});
