import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { officeMime } from "../src/workbench/office.js";

function python(script, input) {
  const result = spawnSync("docker", ["run", "--rm", "--pull=never", "-i", "--network=none",
    "--read-only", "--tmpfs=/tmp", process.env.P3_RUNNER_IMAGE, "python3", "-IB", "-c", script],
  { input, maxBuffer: 2 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

export async function verifyExcel({ http, json, chat, eventually, ownerA, ownerB, cookie }) {
  const source = python(`
from openpyxl import Workbook
import sys
w = Workbook()
s = w.active
s.title = '订单'
s.append(['部门','状态','金额'])
for row in [('甲','已付',100.5),('甲','已付',0),('甲','已取消',999),('乙','已付',20)]:
    s.append(row)
w.create_sheet('说明')
w.save(sys.stdout.buffer)`);
  const api = "/api/workbench";
  const file = api + "/files?name=" + encodeURIComponent("订单.xlsx");
  await http(file, { ...ownerA, body: source, headers: { "Content-Type": "application/octet-stream" } });
  const list = await json(api + "/files?sizes", ownerA);
  assert.ok(list.some(f => f.name === "订单.xlsx" && f.size === source.length));
  assert.ok(!(await json(api + "/files", ownerB)).includes("订单.xlsx"));
  const bash = command => ({ name: "bash", args: { command }, expect: '"exitCode":0' });
  async function scenario(steps, projectId, artifactIds = [], checkReadBack = false) {
    const prompt = "P5 sandbox fixture " + JSON.stringify({ account: "a", steps, checkReadBack });
    const run = await chat(ownerA.account, prompt, undefined, projectId, { approvalMode: "auto", artifactIds });
    const result = await eventually(async () => {
      const { runs } = await json(api + "/chats/" + run.id, ownerA);
      return runs.find(row => row.id === run.runId);
    }, row => ["completed", "cancelled", "failed"].includes(row?.status));
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(result.answer, "P5 sandbox scenario passed");
    return result.artifacts;
  }
  const [artifact] = await scenario([
    { name: "list_workspace_files", args: {}, expect: "订单.xlsx" },
    { name: "import_workspace_file", args: { name: "订单.xlsx" }, expect: "/tmp/workspace-inputs/订单.xlsx" },
    bash(`python3 - <<'PY'
from openpyxl import load_workbook, Workbook
from collections import defaultdict
s = load_workbook('/tmp/workspace-inputs/订单.xlsx',data_only=True)['订单']
out = Workbook()
out.active.title = '明细'
totals = defaultdict(float)
for dept,status,amount in s.iter_rows(min_row=2, values_only=True):
    if status == '已取消': continue
    totals[dept] += amount
    out.active.append([dept,amount])
summary = out.create_sheet('汇总')
for dept, amount in totals.items(): summary.append([dept,amount])
summary.append(['总计',sum(totals.values())])
out.save('/output/result.xlsx')
assert load_workbook('/output/result.xlsx')['汇总']['B3'].value == 120.5
PY`),
    { name: "publish_artifact", args: { path: "/output/result.xlsx", name: "汇总.xlsx" }, expect: "Artifact ID:" },
  ]);
  assert.equal(artifact.format, "xlsx");
  const url = api + "/artifacts/" + artifact.id;
  const download = await http(url + "/download", ownerA);
  assert.equal(download.headers.get("content-type"), officeMime.xlsx);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(artifact.size, bytes.length);
  const hash = createHash("sha256").update(bytes).digest("hex");
  assert.equal((await json(url, ownerA)).sha256, hash);
  await http(url + "/preview", { ...ownerA, expect: 415 });
  await http(url + "/download", { ...ownerB, expect: 404 });
  assert.deepEqual(Buffer.from(await (await http(file, ownerA)).arrayBuffer()), source);
  python(`
import sys, io
from openpyxl import load_workbook
w = load_workbook(io.BytesIO(sys.stdin.buffer.read()))
assert list(w['明细'].values) == [('甲',100.5),('甲',0),('乙',20)]
assert list(w['汇总'].values) == [('甲',100.5),('乙',20),('总计',120.5)]`, bytes);
  console.log("Excel download verified", bytes.length, "bytes, total 120.50");
  const project = await json("/api/projects", { ...ownerA, expect: 201, data: { name: "Excel", git: false, files: [] } });
  const path = "/tmp/artifact-inputs/" + artifact.id + "/汇总.xlsx";
  await scenario([bash("echo '" + hash + "  " + path + "' | sha256sum -c -")], project.id, [artifact.id]);
  console.log("Excel project reimport verified");

  const invalid = await scenario([
    bash(`python3 - <<'PY'
from zipfile import ZipFile, ZIP_DEFLATED
from openpyxl import Workbook
for name, member, size in [('macro','xl/vbaProject.bin',1), ('expanded','padding',33554433)]:
    path = '/tmp/' + name + '.xlsx'
    Workbook().save(path)
    with ZipFile(path, 'a', ZIP_DEFLATED) as z: z.writestr(member, bytes(size))
PY`),
    ...["macro", "expanded"].map(name => ({ name: "publish_artifact",
      args: { name: name + ".xlsx", path: "/tmp/" + name + ".xlsx" }, expect: "unsupported XLSX" })),
  ]);
  assert.equal(invalid?.length ?? 0, 0);
  console.log("Macro and excessive ZIP expansion refused without publishing");

  const edge = python(`
from zipfile import ZipFile
import sys, io
data = io.BytesIO(sys.stdin.buffer.read())
with ZipFile(data, 'a') as z:
    # A stored entry adds 30 local and 46 central directory bytes plus its name twice.
    z.writestr('padding', bytes(1048576 - len(data.getvalue()) - 76 - 2*len('padding')))
sys.stdout.buffer.write(data.getvalue())`, bytes);
  assert.equal(edge.length, 1048576);
  const upload = (name, body) => http(api + "/files?name=" + encodeURIComponent(name), { ...ownerA, body,
    headers: { "Content-Type": "application/octet-stream" } });
  await upload("edge.xlsx", edge);
  await upload("bad.xlsx", Buffer.from("not a workbook"));
  await upload("large.xlsx", Buffer.concat([edge, Buffer.alloc(1)]));
  const names = await json(api + "/files?sizes", ownerA);
  assert.equal(names.find(f => f.name === "large.xlsx").size, 1048577);
  if (process.env.P5_PARSER_CONTAINER) {
    const { verifyDocuments } = await import("./verify-documents.mjs");
    const context = { scenario, python, bash, upload, http, ownerA, ownerB, project, artifact };
    const { word, pdf } = await verifyDocuments(context);
    const { verifyOfficeRelease } = await import("./verify-office-release.mjs");
    await verifyOfficeRelease({ ...context, word, pdf, chat, json, eventually });
  }
  if (process.env.P5_TEST_CHROME) await verifyPicker(cookie);
  const [copy] = await scenario([
    { name: "import_artifact", args: { name: "汇总.xlsx" }, expect: path },
    bash("echo '" + hash + "  " + path + "' | sha256sum -c -"),
    { name: "import_workspace_file", args: { name: "large.xlsx" }, expect: "1 MiB" },
    { name: "import_workspace_file", args: { name: "bad.xlsx" }, expect: "unsupported XLSX" },
    { name: "import_workspace_file", args: { name: "edge.xlsx" }, expect: "/tmp/workspace-inputs/edge.xlsx" },
    bash("truncate -s 1048577 /tmp/oversize.xlsx"),
    { name: "publish_artifact", args: { name: "oversize.xlsx", path: "/tmp/oversize.xlsx" }, expect: "1 MiB" },
    { name: "publish_artifact", args: { name: "copy.xlsx", path: "/tmp/workspace-inputs/edge.xlsx" }, expect: "Artifact ID:" },
  ]);
  assert.deepEqual(Buffer.from(await (await http(api + "/artifacts/" + copy.id + "/download", ownerA)).arrayBuffer()), edge);
  console.log("Excel 1 MiB binary round trip and invalid format rejection verified");
}

async function verifyPicker(cookie) {
  const { withChrome } = await import("./chrome-session.mjs");
  await withChrome(process.env.P5_TEST_URL, async ({ evaluate, wait, call }) => {
    const split = cookie.indexOf("=");
    await call("Network.setCookie", { url: process.env.P5_TEST_URL, name: cookie.slice(0, split),
      value: cookie.slice(split + 1), path: "/", httpOnly: true });
    await call("Page.navigate", { url: process.env.P5_TEST_URL });
    const selector = '.topbar button[aria-label="工作区文件"], .topbar button[aria-label="Workspace files"]';
    const button = `document.querySelector(${JSON.stringify(selector)})`;
    await wait(() => evaluate(`Boolean(${button})`), "files");
    const names = process.env.P5_PARSER_CONTAINER ? ["订单.xlsx", "月报.docx", "月报.pdf"] : ["订单.xlsx"];
    for (const name of names) {
      const quoted = JSON.stringify(name);
      await evaluate(`${button}.click()`);
      await wait(() => evaluate(`document.querySelector('.file-list')?.innerText.includes("1 MiB")`), "size warning");
      await evaluate(`[...document.querySelectorAll('.file-list li')].find(li =>
        li.querySelector('a').textContent === ${quoted}).querySelector('button').click()`);
      await wait(() => evaluate(`document.querySelector('.composer textarea')?.value.includes(${quoted})`), name + " in draft");
    }
    console.log("Mobile Chrome office picker and oversize notice verified");
  });
}
