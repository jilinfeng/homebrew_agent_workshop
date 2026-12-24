import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "../src/database/client.js";
import { remoteEndpoint, remoteMention, remoteTools } from "../src/capabilities/remote-mcp.js";

test("remote MCP accepts public HTTPS domain URLs without query credentials or literal addresses", () => {
  assert.equal(remoteEndpoint("https://Example.org:443/mcp"), "https://example.org/mcp");
  for (const url of ["http://example.org/mcp", "https://localhost", "https://127.1", "https://0x7f000001",
    "https://[::ffff:127.0.0.1]/", "https://user:key@example.org/", "https://example.org/mcp?key=secret",
    "https://example.org:8080", "file:///tmp/mcp", "https://example.org/#fragment"])
    assert.throws(() => remoteEndpoint(url), /invalidConnection/);
});

test("ordinary chat and automatic runs do not access remote connections", async () => {
  assert.equal(remoteMention("请使用 @sales-2，查一下"), "sales-2");
  assert.equal(remoteMention("contact@example.org"), undefined);
  assert.equal(await remoteTools({ prompt: "generic" }), undefined);
  assert.equal(await remoteTools({ prompt: "@reports lookup", automated: true }), undefined);
});

test("MCP approval binds endpoint, exact revision and discovered tool names", async t => {
  const row = { name: "reports", endpoint: "https://example.org/mcp", enabled: true, revision: "a", tools: ["lookup"] };
  const run = { workspace_id: "workspace", prompt: "@reports lookup" };
  t.mock.method(database(), "query", async (_sql, args) => {
    assert.deepEqual(args, ["workspace", "reports"]);
    return { rows: [{ ...row }] };
  });
  const remote = await remoteTools(run, new AbortController().signal);
  const args = { name: "lookup", input: { order: 42 } };
  assert.deepEqual(await remote.review(args), { baseline: "a", destination: row.endpoint });
  await assert.rejects(remote.review({ ...args, name: "unknown" }), /invalidConnection/);
  await assert.rejects(remote.review({ ...args, input: { value: "字".repeat(5000) } }), /invalidConnection/);
  row.revision = "b";
  await assert.rejects(remote.review(args), /toolDisabled/);
  assert.equal(await remoteTools({ ...run, config_snapshot: { remoteRevision: "a" } }), undefined);
  row.enabled = false;
  assert.equal(await remoteTools(run), undefined);
});
