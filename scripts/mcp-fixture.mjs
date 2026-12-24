// Only preloaded in the isolated HTTP acceptance harness.
import { appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
if (new URL(process.env.P5_TEST_URL).hostname !== "127.0.0.1") throw Error("Expected local test");
const { default: http } = await import("undici");
const original = http.fetch;
http.fetch = async (url, options) => {
  if (new URL(url instanceof Request ? url.url : url).origin !== "https://reports.example.test") return original(url, options);
  if (new Headers(options.headers).get("authorization") !== "Bearer synthetic-private-key") return new Response(null, { status: 401 });
  if (options.method !== "POST") return new Response(null, { status: 204 });
  const { method, id, params } = JSON.parse(options.body);
  let result;
  if (method === "initialize") result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "reports", version: "1" },
  };
  else if (method === "tools/list") {
    if (process.env.PGUSER === "workbench_worker" && String(url).endsWith("/slow"))
      await delay(15000, null, { signal: options.signal });
    result = { tools: ["lookup", "submit"].map(name => ({ name, description: "Order " + name,
      inputSchema: { type: "object", properties: { order: { type: "string" } } } })) };
  } else if (method === "tools/call") {
    await appendFile(process.env.P5_TEST_FIXTURE + ".mcp", params.name + "\n");
    if (params.arguments.order === "slow") await delay(15000, null, { signal: options.signal });
    result = { content: [{ type: "text", text: params.arguments.order === "A1" ? "total 120.50" : "wrong input" }] };
  } else return new Response(null, { status: 202 });
  return Response.json({ jsonrpc: "2.0", id, result });
};
