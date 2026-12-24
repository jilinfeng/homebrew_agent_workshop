import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { documentIndex } from "../src/capabilities/document-text.js";
import { officeLimit } from "../src/workbench/office.js";

const execute = promisify(execFile);
const api = "/api/workbench";
const input = file => "/tmp/artifact-inputs/" + file.id + "/" + file.name;
const index = file => documentIndex({ ...file, path: input(file) });
const workspace = name => "/tmp/workspace-inputs/" + name;
const load = (name, expect = workspace(name)) => ({ name: "import_workspace_file", args: { name }, expect });
const publish = (path, name, expect = "Artifact ID:") => ({ name: "publish_artifact", args: { path, name }, expect });

async function lifecycle({ http, ownerA, chat, json, eventually }) {
  const { P5_TEST_CONTAINER: container, P3_SANDBOX_SPOOL: spool, P1_DATA_DIR: data } = process.env;
  const db = new pg.Client();
  await db.connect();
  try {
    for (const cancel of [true, false]) {
      const steps = [load("月报.docx")];
      if (cancel) steps.push(publish(workspace("月报.docx"), "pending.docx"));
      steps.push({ name: "bash", args: { command: "cp /tmp/workspace-inputs/月报.docx /output/partial.docx; sleep 60" },
        expect: '"timedOut":true' });
      const prompt = "P5 sandbox fixture " + JSON.stringify({ account: "a", steps, finalWithoutTools: true });
      const run = await chat(ownerA.account, prompt, undefined, null, { approvalMode: "auto" });
      const row = async () => (await json(api + "/chats/" + run.id, ownerA)).runs.find(r => r.id === run.runId);
      const exists = async () => (await execute("docker", ["ps", "-aq", "--filter", "name=^/" + container + "$"])).stdout.trim();
      if (cancel) {
        await eventually(async () => {
          const result = await execute("docker", ["exec", container, "test", "-s", "/output/partial.docx"]).catch(() => null);
          if (!result && ["failed", "completed"].includes((await row()).status)) assert.fail("ended before cancellation");
          return !!result;
        }, Boolean);
        const staged = await db.query("SELECT name FROM p5_chat_artifact_staging WHERE run_id=$1", [run.runId]);
        assert.equal(staged.rows[0]?.name, "pending.docx");
        await http(api + "/runs/" + run.runId + "/cancel", { ...ownerA, data: {} });
      }
      const result = await eventually(row, r => ["completed", "failed", "cancelled"].includes(r.status));
      assert.equal(result.status, cancel ? "cancelled" : "completed", JSON.stringify(result));
      if (!cancel) assert.equal(result.answer, "P5 sandbox scenario passed");
      assert.equal(result.artifacts?.length ?? 0, 0);
      const prefix = run.runId.replaceAll("-", "");
      await eventually(async () => {
        const pending = await Promise.all(["chat-requests", "chat-responses"].map(dir => readdir(join(spool, dir))));
        return !pending.flat().some(f => f.startsWith(prefix)) && !await exists();
      }, Boolean);
      for (const table of ["p5_chat_artifact_staging", "p5_chat_sandbox_slots", "artifacts"]) {
        assert.equal((await db.query("SELECT 1 FROM " + table + " WHERE run_id=$1", [run.runId])).rowCount, 0, table);
      }
      if (cancel) await assert.rejects(stat(join(data, "pi", ownerA.workspace, run.id, run.runId)), { code: "ENOENT" });
      console.log(cancel ? "Cancelled after staging" : "Bash time limit reached", "container, spool, slots and temporary artifacts reclaimed");
    }
  } finally {
    await db.end();
  }
}

export async function verifyOfficeRelease(context) {
  const { scenario, http, ownerA, project, word, pdf, artifact, python, upload, bash } = context;
  const download = async file => Buffer.from(await (await http(api + "/artifacts/" + file.id + "/download", ownerA)).arrayBuffer());
  const [summary] = await scenario([bash(`python3 - <<'PY'
import json
from openpyxl import load_workbook
def rows(path):
    return [json.loads(line) for file in json.load(open(path))['files'] for line in open(file)]
sheet = load_workbook('${input(artifact)}')['汇总']
table = rows('${index(word)}')
pages = rows('${index(pdf)}')
amount = sheet['B3'].value
assert any(r['locator'].get('row') == 3 and str(amount) in r['body'] for r in table)
assert any(r['locator'].get('page') == 1 and str(amount) in r['body'] for r in pages)
assert '已排除取消订单' in pages[1]['body']
json.dump(dict(total=amount, pages=len(pages)),open('/output/check.json','w'))
PY`), publish("/output/check.json", "check.json")], project.id, [artifact.id, word.id, pdf.id]);
  assert.deepEqual(JSON.parse(await download(summary)), { total: 120.5, pages: 2 });
  console.log("Three attachments reconciled in one project run");
  await lifecycle(context);
  for (const file of [word, pdf]) {
    const source = await download(file);
    const bytes = file.format === "docx" ? python(`
from zipfile import ZipFile
import sys, io
data = io.BytesIO(sys.stdin.buffer.read())
with ZipFile(data, 'a') as z:
    z.writestr('padding', bytes(1048576 - len(data.getvalue()) - 76 - 2*len('padding')))
sys.stdout.buffer.write(data.getvalue())`, source) : (() => {
      const offset = source.lastIndexOf("startxref");
      assert.ok(offset > 0);
      return Buffer.concat([source.subarray(0, offset), Buffer.alloc(officeLimit - source.length, 32), source.subarray(offset)]);
    })();
    assert.equal(bytes.length, officeLimit);
    const edge = "edge." + file.format;
    const large = "large." + file.format;
    await upload(edge, bytes);
    await upload(large, Buffer.concat([bytes, Buffer.alloc(1)]));
    const copies = await scenario([load(large, "1 MiB"), load(edge),
      bash("truncate -s 1048577 /output/" + large), publish("/output/" + large, large, "1 MiB"),
      publish(workspace(edge), edge)]);
    assert.equal(copies.length, 1);
    assert.deepEqual(await download(copies[0]), bytes);
    console.log(file.format, "1 MiB exact-byte round trip and oversize rejection passed");
  }
}
