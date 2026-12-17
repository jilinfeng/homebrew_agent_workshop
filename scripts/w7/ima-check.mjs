import { imaBrowser } from "./ima-browser.mjs";
import { testApi, until, settingsFor } from "./local-http.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
const api = await testApi();
const workspace = await api("workspace");
execFileSync(process.execPath, ["src/database/setup.js", "import-model-credential", workspace.id, "qwen"], {
  input: "synthetic-w7\n",
});
const ima = (path, data = {}, expected) => api("knowledge/ima/" + path, data, expected);
const credentials = { clientId: "synthetic-id", apiKey: "synthetic-key", revision: null };
const connection = await ima("connect", credentials);
const { revision, page } = connection;
assert.ok(revision);
assert(!JSON.stringify(connection).includes("synthetic"));
await ima("connect", { ...credentials, revision, apiKey: "incorrect" }, 409);
const folder = await ima("folders", { revision, token: page.items[0].token });
const sub = await ima("folders", { revision, token: folder.items[0].token });
assert.equal(sub.current.path, "Example");
const bound = await ima("bindings", { revision, tokens: [sub.current.token] });
await ima("bindings", { revision, tokens: [] }, 409);
const {
  bindings: [binding],
  endpointVersion,
} = await ima("connection", { model: "qwen" });
const externalKnowledge = {
  provider: "ima",
  query: "核验",
  bindingId: binding.id,
  bindingVersion: binding.version,
  endpointVersion,
};
let requests = 0;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { messages, model, tools } = JSON.parse(Buffer.concat(chunks));
  const content = JSON.stringify(messages);
  assert(!content.includes("never-echo"));
  if (content.includes("样例字段为绿色")) {
    assert.match(content, /A waived check never implies full approval/);
    assert.match(content, /Separate current rules from historical proposals/);
    assert(!content.includes("pageHint"));
  }
  assert((tools ?? []).every((tool) => tool.function.name.startsWith("kb_")));
  requests++;
  const mixed = tools?.length > 0;
  const invoke = mixed && !messages.some((m) => m.role === "tool");
  const queryId = /queryId[^0-9a-f]{1,15}([0-9a-f-]{36})/iu.exec(content)?.[1];
  const answer = content.includes("本地核验是蓝色")
    ? "蓝色 [K1]"
    : content.includes("样例字段为绿色")
      ? "绿色 [K1]"
      : "未知";
  const payloadDelta = invoke
    ? {
        tool_calls: [
          {
            index: 0,
            id: "call1",
            type: "function",
            function: {
              name: "kb_search",
              arguments: JSON.stringify({ queryId, keywords: ["核验"], documents: ["D1"] }),
            },
          },
        ],
      }
    : { content: answer };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [delta, finish_reason] of [
    [{ role: "assistant" }, null],
    [payloadDelta, null],
    [{}, invoke ? "tool_calls" : "stop"],
  ])
    res.write(
      "data: " +
        JSON.stringify({
          id: "ima",
          model,
          object: "chat.completion.chunk",
          created: 1,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n",
    );
  res.end("data: [DONE]\n\n");
});
server.listen(39542, "127.0.0.1");
await once(server, "listening");
try {
  const input = {
    model: "qwen",
    locale: "zh-CN",
    prompt: "核验的样例字段是什么？",
    knowledge: { mode: "off" },
    externalKnowledge,
  };
  const send = (other = {}, expected) =>
    api("chat", { ...input, runId: randomUUID(), id: randomUUID(), ...other }, expected);
  await send({ temporary: true }, 409);
  await send({ externalKnowledge: { ...externalKnowledge, endpointVersion: "changed" } }, 409);
  const run = async (other) => {
    const { id } = await send(other);
    return until(async () => {
      const r = (await api("workbench/chats/" + id)).runs[0];
      if (["queued", "running"].includes(r.status)) return;
      assert.equal(r.status, "completed", r.error);
      return r;
    });
  };
  const result = await run();
  assert.match(result.answer, /绿色/);
  assert(result.knowledgeRefs[0].cited);
  assert(!JSON.stringify(result).includes("never-echo"));
  const ref = { id: "K1", runId: result.id };
  const preview = await ima("preview", ref);
  assert.match(preview.body, /绿色/);
  assert.equal(preview.offset, preview.body.lastIndexOf("核验"));
  assert.equal(preview.length, 2);
  assert.equal(preview.changed, false);
  const limited = await run({ externalKnowledge: { ...externalKnowledge, query: "限流" } });
  assert.equal(limited.knowledgeRefs[0].issue, "imaLimited");
  const { id } = await api("knowledge/create", { name: "对照库" });
  const path = "knowledge/" + id + "/";
  await api(
    path + "settings",
    await settingsFor(api, id, { name: "对照库", models: ["qwen"], enabled: true, bindings: [] }),
  );
  await api(path + "upload?path=sample.md", Buffer.from("# 核验\n本地核验是蓝色。"));
  await until(async () => (await api("knowledge/list")).some((item) => item.id === id && item.ready === 1));
  const fallback = await run({
    knowledge: { mode: "only", ids: [id] },
    externalKnowledge: { ...externalKnowledge, query: "限流" },
  });
  assert.match(fallback.answer, /蓝色/);
  assert.equal(fallback.knowledgeRefs.at(-1).issue, "imaLimited");
  await api(
    path + "settings",
    await settingsFor(api, id, { name: "对照库", models: ["qwen"], enabled: false, bindings: [] }),
  );
  const login = await fetch(process.env.P5_TEST_URL + "/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: process.env.P5_TEST_URL },
    body: JSON.stringify({ email: "b@example.test", password: process.env.W7_TEST_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  const cross = await fetch(process.env.P5_TEST_URL + "/api/knowledge/ima/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: process.env.P5_TEST_URL, Cookie: cookie },
    body: JSON.stringify(ref),
  });
  assert.equal(cross.status, 404);
  await ima("disconnect", { revision: bound.revision });
  await ima("preview", ref, 409);
  await send({}, 409);
  if (process.env.P5_TEST_CHROME) await imaBrowser();
  console.log("ima binding, nested scope, citation, preview, rate limit and disconnect passed", requests);
} finally {
  server.close();
}
