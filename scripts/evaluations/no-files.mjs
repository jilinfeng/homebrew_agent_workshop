// An empty, non-executing fixture for project chats. Reject all file/tool operations.
import { writeFileSync, readFileSync, renameSync, mkdirSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
const d = process.env.P3_SANDBOX_SPOOL;
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.equal(process.env.PGDATABASE, "p5_ci");
for (const f of ["chat-requests", "chat-responses"]) mkdirSync(d + "/" + f, { recursive: true });
function publish(name, obj) {
  writeFileSync(name + ".tmp", JSON.stringify(obj));
  renameSync(name + ".tmp", name);
}
const seen = new Set();
for (;;) {
  publish(d + "/ready.json", { chatProtocol: 7, protocol: 3, at: Date.now() });
  for (const f of readdirSync(d + "/chat-requests")) {
    if (!f.endsWith(".json") || seen.has(f)) continue;
    const x = JSON.parse(readFileSync(d + "/chat-requests/" + f));
    const status = { start: "ready", close: "closed", cleanup: "cleaned" }[x.operation];
    assert.ok(status && x.protocol === 7);
    if (x.operation === "start") assert.ok(x.payload.project && !x.payload.git);
    publish(d + "/chat-responses/" + f, { status });
    seen.add(f);
  }
  await delay(50);
}
