import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export async function verifyRemote({ http, json, chat, chatRun, eventually, ownerA, ownerB }) {
  const base = "/api/capabilities/mcp";
  const endpoint = "https://reports.example.test/mcp";
  const data = { name: "reports", endpoint, credential: "synthetic-private-key" };
  const action = (action, owner = ownerA, expect = 200) => json(base + "/reports/" + action, { ...owner, data: {}, expect });
  await http(base, { ...ownerA, data: { ...data, endpoint: "https://127.0.0.1/" }, expect: 400 });
  await http(base, { ...ownerA, data: { ...data, credential: "wrong" }, expect: 502 });
  await http(base, { ...ownerA, data, expect: 201 });
  assert.deepEqual((await action("check")).tools, ["lookup","submit"]);
  assert.ok(!JSON.stringify(await json(base, ownerA)).includes(data.credential));
  assert.deepEqual(await json(base, ownerB), []);
  await action("disable", ownerB, 404);
  const start = (prompt) => chat(ownerA.account, prompt, undefined, null, { approvalMode: "auto" });
  const wait = (run) => eventually(() => chatRun(run, ownerA), row => row.approval || ["failed","cancelled","completed"].includes(row.status));
  const decide = async (run, decision, order = "A1") => {
    const pending = await wait(run);
    assert.equal(pending.approval?.destination, endpoint, JSON.stringify(pending).slice(0,700));
    assert.equal(pending.approval.args.input.order, order);
    await json("/api/workbench/runs/" + run.runId + "/approval", { ...ownerA, data: { id: pending.approval.id, decision } });
    return eventually(() => chatRun(run, ownerA), row => ["failed","cancelled","completed"].includes(row.status));
  };
  const report = await decide(await start("@reports lookup"), "approve");
  assert.equal(report.status, "completed", report.error);
  assert.equal(report.artifacts.length, 1);
  const download = await http("/api/workbench/artifacts/" + report.artifacts[0].id + "/download", ownerA);
  assert.match(await download.text(), /total 120\.50/);
  assert.equal((await decide(await start("@reports submit"), "reject")).status, "cancelled");
  const revoked = await start("@reports submit");
  await wait(revoked);
  await action("disable");
  await action("enable");
  assert.equal((await decide(revoked, "approve")).status, "failed");
  assert.equal((await decide(await start("@reports submit"), "approve")).status, "completed");
  const uncertain = await decide(await start("@reports submit slow"), "approve", "slow");
  assert.equal(uncertain.status, "completed", uncertain.error);
  assert.equal(uncertain.approvalRecords.at(-1).outcome, "unknown");
  assert.equal(uncertain.artifacts[0].name, "local.md");
  assert.equal(await readFile(process.env.P5_TEST_FIXTURE + ".mcp", "utf8"), "lookup\nsubmit\nsubmit\n");
  await action("delete");
  assert.deepEqual(await json(base, ownerA), []);
  await http(base, { ...ownerA, data: { ...data, endpoint: "https://reports.example.test/slow" }, expect: 201 });
  const slow = await wait(await start("@reports timeout"));
  assert.equal(slow.answer, "local fallback", slow.error);
  await action("delete");
  console.log("Remote MCP isolation, lookup to report, approval, rejection, revocation, timeout and cleanup passed");
}
