import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chatSandboxTools } from "../src/capabilities/chat-sandbox.js";
import { scopedLockedConnection } from "../src/database/client.js";

async function waitFor(directory, suffix, ignore) {
  for (let i = 0; i < 200; i++) {
    const name = (await readdir(directory)).find(file => file !== ignore && file.endsWith(suffix));
    if (name) return name;
    await delay(10);
  }
  assert.fail("Missing sandbox request " + suffix);
}

for (const cause of ["database", "signal", "deadline", "already promoted"]) {
  test("project write keeps its transaction until supervisor acknowledgement: " + cause, async t => {
    const spool = await mkdtemp(join(tmpdir(), "sandbox-cancellation-"));
    const previous = process.env.P3_SANDBOX_SPOOL;
    process.env.P3_SANDBOX_SPOOL = spool;
    t.after(async () => {
      if (previous === undefined) delete process.env.P3_SANDBOX_SPOOL;
      else process.env.P3_SANDBOX_SPOOL = previous;
      await rm(spool, { recursive: true, force: true });
    });
    const requests = join(spool, "chat-requests"), responses = join(spool, "chat-responses");
    await mkdir(requests);
    await mkdir(responses);
    await writeFile(join(spool, "ready.json"), JSON.stringify({ chatProtocol: 7, at: Date.now() }));
    async function respond(name, status) {
      const path = join(responses, name);
      await writeFile(path + ".tmp", JSON.stringify({ status }));
      await rename(path + ".tmp", path);
    }
    let locked = false, cancelled = false;
    const client = scopedLockedConnection({
      async query(sql) {
        if (sql.includes("pg_advisory_xact_lock(")) locked = true;
        if (["COMMIT", "ROLLBACK"].includes(sql)) locked = false;
        return { rows: [{ allowed: !cancelled, slot: "active", limits: {} }] };
      },
    });
    let remaining = 10000;
    const controller = new AbortController();
    const tools = chatSandboxTools({
      run: { id: randomUUID(), workspace_id: randomUUID(), session_id: randomUUID(), project_id: randomUUID(), limits: {} },
      client, signal: controller.signal, onStop: () => controller.abort("stopped"), onQueue: async () => {},
      timeLeft: () => remaining,
    });
    const write = tools.find(tool => tool.name === "write").execute("call", { name: "a.txt", content: "test" });
    const start = await waitFor(requests, ".json");
    if (cause === "deadline") remaining = 120;
    await respond(start, "ready");
    const name = await waitFor(requests, ".json", start);
    const request = JSON.parse(await readFile(join(requests, name)));
    assert.equal(request.operation, "write");
    assert.equal(request.protocol, 7);
    if (cause === "database") cancelled = true;
    else if (cause !== "deadline") controller.abort("stopped");
    assert.equal(await waitFor(requests, ".cancel"), name.replace(/\.json$/, ".cancel"));
    assert.ok((await readdir(requests)).includes(name));
    assert.equal(locked, true);
    if (cause === "database") assert.equal(controller.signal.reason, "stopped");
    const status = cause === "already promoted" ? "ok" : cause === "deadline" ? "timeout" : "cancelled";
    await respond(name, status);
    if (status === "ok") await write;
    else await assert.rejects(write, status === "timeout" ? /timeout/ : /stopped/);
    assert.equal(locked, false);
    assert.deepEqual(await readdir(requests), []);
    assert.deepEqual(await readdir(responses), []);
  });
}
