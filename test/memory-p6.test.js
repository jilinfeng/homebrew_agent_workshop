import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { meter } from "../scripts/p6-memory/ledger.mjs";

const url = "https://api.deepseek.com/chat/completions";
const fixtureKey = "sk-offline-fixture";
function setup(t, response, folder = ".") {
  const root = mkdtempSync(join(tmpdir(), "p6-test-"));
  const original = globalThis.fetch;
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    globalThis.fetch = original;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync("keys");
  writeFileSync("keys/deepseek-key.md", fixtureKey);
  mkdirSync(".w7-runs/v072/requests", { recursive: true });
  writeFileSync(".w7-runs/v072/requests/stop", "budget");
  let sent = 0;
  globalThis.fetch = async (endpoint, opts) => {
    sent++;
    assert.equal(endpoint, url);
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers.authorization, "Bearer " + fixtureKey);
    return new Response(response);
  };
  const ledger = meter("pilot", join(root, folder));
  ledger.begin({ arm: "semantic", index: 0, type: "chat" });
  const request = (patch = {}) =>
    fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer p6-synthetic-only" },
      body: JSON.stringify({
        model: "deepseek-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        stream: true,
        ...patch,
      }),
    });
  return { ledger, request, root, sent: () => sent };
}

test("P6 records one streamed usage result without storing keys or changing Wiki state", async (t) => {
  const { ledger, request, sent } = setup(
    t,
    'data: {"choices":[]}\n\ndata: {"model":"deepseek-flash","usage":{"prompt_tokens":33,"completion_tokens":2,"total_tokens":35}}\n\ndata: [DONE]\n'
  );
  await (await request()).text();
  await ledger.finish();
  assert.deepEqual(ledger.totals(), { used: 1, input: 33, output: 2 });
  assert.equal(sent(), 1);
  assert.equal(readFileSync(".w7-runs/v072/requests/stop", "utf8"), "budget");
  for (const path of readdirSync("requests"))
    assert.ok(!readFileSync(join("requests", path), "utf8").includes(fixtureKey));
});
test("P6 refuses unpriced outcomes and cannot resume a reservation with no receipt", async (t) => {
  const { ledger, request, root, sent } = setup(t, "data: [DONE]\n");
  await (await request()).text();
  await assert.rejects(ledger.finish(), /Unknown usage/);
  await assert.rejects(request(), /Unknown usage/);
  assert.equal(sent(), 1);
  assert.throws(() => meter("main", root), { code: "ENOENT" });
});
test("P6 rejects other tools before dispatch", async (t) => {
  const { request, sent } = setup(t, "");
  await assert.rejects(request({ tools: [{ function: { name: "other" } }] }));
  assert.equal(sent(), 0);
});
test("P6 honors the experiment stop file before dispatch", async (t) => {
  const { request, sent } = setup(t, "");
  writeFileSync("stop", "cancel");
  await assert.rejects(request(), /limit reached/);
  assert.equal(sent(), 0);
});

test("P6 resumes paid organizer receipts locally and refuses duplicate chats", async (t) => {
  const { request, root, sent } = setup(t, "");
  const put = (slot, type) => {
    writeFileSync(join("requests", String(slot)), "{}");
    writeFileSync(
      join("requests", slot + ".json"),
      JSON.stringify({
        stage: "main",
        arm: "semantic",
        index: 2,
        type,
        input: 120,
        output: 20,
        result: '{"actions":[]}',
        finish: "stop",
      })
    );
  };
  put(1, "organizer");
  put(2, "chat");
  const ledger = meter("main", root);
  const tag = { arm: "semantic", index: 2 };
  const capture = ledger.begin({ ...tag, type: "organizer" });
  const response = await request({
    stream: false,
    messages: [{ content: "test" }, { content: '{"notes":"test"}' }],
  });
  assert.equal((await response.json()).choices[0].message.content, capture.result);
  assert.equal(sent(), 0);
  assert.deepEqual(ledger.totals(), { used: 2, input: 240, output: 40 });
  assert.throws(() => ledger.begin({ ...tag, type: "chat" }), /Cannot resend/);
});

for (const run of ["p65", "p7"])
  for (const [name, used, input, output] of [
    ["requests", 600, 1, 1],
    ["input", 1, 2500000, 1],
    ["output", 1, 1, 249000],
  ]) {
    test(run + " stops before dispatch at the independent " + name + " limit", async (t) => {
      const folder = ".w7-runs/" + run;
      const { request, sent } = setup(t, "", folder);
      const dir = join(folder, "requests");
      for (let i = 1; i <= used; i++) {
        writeFileSync(join(dir, String(i)), "{}");
        writeFileSync(join(dir, i + ".json"), JSON.stringify({ stage: "pilot", input, output }));
      }
      const ledger = meter("main", folder);
      ledger.begin({ arm: "basic", index: 0, type: "chat" });
      await assert.rejects(request(), /limit reached/);
      assert.equal(sent(), 0);
      assert.equal(readdirSync(dir).length, used * 2);
      assert.equal(readFileSync(".w7-runs/v072/requests/stop", "utf8"), "budget");
    });
  }

test("P6.5 holds out complete statements, notes and questions from the previous main set", async () => {
  const { holdout: previous } = await import("../scripts/p2/p45.mjs");
  const { holdout, controls } = await import("../scripts/p6-memory/p65.mjs");
  const content = (rows) =>
    rows.flatMap((s) => [...s.prompts, ...s.notes.map((n) => n.content), s.query]).filter(Boolean);
  const old = new Set(content(previous));
  assert.ok([...content(holdout), ...controls].every((s) => !old.has(s)));
  assert.equal(new Set([...holdout.map((s) => s.query).filter(Boolean), ...controls]).size, 100);
});

test("P7 uses new prompts, notes and follow-ups against both prior main sets", async () => {
  const p6 = await import("../scripts/p2/p45.mjs");
  const p65 = await import("../scripts/p6-memory/p65.mjs");
  const { holdout, controls } = await import("../scripts/p6-memory/p7.mjs");
  const text = (rows) =>
    rows.flatMap((s) => [...s.prompts, ...s.notes.map((n) => n.content), s.query]).filter(Boolean);
  const old = new Set([...text(p6.holdout), ...text(p65.holdout), ...p65.controls]);
  assert.ok([...text(holdout), ...controls].every((line) => !old.has(line)));
  assert.equal(new Set([...holdout.map((s) => s.query).filter(Boolean), ...controls]).size, 100);
  assert.deepEqual(
    ["REINFORCE", "ADD", "UPDATE", "DISTINCT", "IGNORE", "CONFLICT"].map(
      (g) => holdout.filter((s) => s.group === g).length
    ),
    [40, 20, 10, 10, 10, 10]
  );
});
