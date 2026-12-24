import assert from "node:assert/strict";
import { documentIndex } from "../src/capabilities/document-text.js";
import { parseFile } from "../src/knowledge/parser.js";
import { officeMime } from "../src/workbench/office.js";

const font = "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc";
const tool = (name, args, expect) => ({ name, args, expect });
const publish = (name, expect = "Read-back:") => tool("publish_artifact", { path: "/output/" + name, name }, expect);
const input = name => "/tmp/workspace-inputs/" + name;
const index = path => documentIndex({ path, format: path.split(".").at(-1) });

export async function verifyDocuments({ scenario, python, bash, upload, http, ownerA, ownerB, project, artifact }) {
  async function download(file) {
    const url = "/api/workbench/artifacts/" + file.id;
    const res = await http(url + "/download", ownerA);
    assert.equal(res.headers.get("content-type"), officeMime[file.format]);
    await http(url + "/preview", { ...ownerA, expect: 415 });
    await http(url + "/download", { ...ownerB, expect: 404 });
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(file.size, bytes.length);
    return bytes;
  }
  const run = script => bash("python3 - <<'PY'\n" + script + "\nPY");
  const [word, pdf] = await scenario([
    run(`
from openpyxl import load_workbook
from docx import Document
from reportlab.pdfgen.canvas import Canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
sheet = load_workbook('/tmp/artifact-inputs/${artifact.id}/汇总.xlsx')['汇总']
d = Document()
d.add_heading('部门月报', 0)
d.add_paragraph('已排除取消订单')
table = d.add_table(rows=0, cols=2)
pdfmetrics.registerFont(TTFont("Chinese", "${font}"))
c = Canvas('/output/月报.pdf')
c.setFont('Chinese', 20)
c.drawString(60,780,'部门月报')
for i,(dept,value) in enumerate(sheet.values):
    label = f'{value:.2f}'
    cells = table.add_row().cells
    cells[0].text = dept
    cells[1].text = label
    c.drawString(60,730-35*i,dept+' '+label)
d.save('/output/月报.docx')
assert Document('/output/月报.docx').tables[0].cell(2,1).text == '120.50'
c.showPage()
c.setFont('Chinese', 16)
c.drawString(60,780,'已排除取消订单')
c.save()`),
    publish("月报.docx", "120.50"), publish("月报.pdf", "120.50"),
  ], project.id, [artifact.id], true);
  const original = await download(word);
  const report = await download(pdf);
  const parsed = await parseFile(report, pdf.name, AbortSignal.timeout(70000));
  assert.equal(parsed.coverage.pages, 2);
  assert.deepEqual(parsed.coverage.ocr, []);
  assert.match(parsed.blocks[0].body, /部门月报.*甲.*100\.50.*乙.*20\.00.*总计.*120\.50/s);
  assert.match(parsed.blocks[1].body, /已排除取消订单/);
  assert.equal(parsed.blocks[1].locator.page, 2);
  console.log("XLSX to DOCX and two-page searchable Chinese PDF verified");
  // A readable file with a wrong amount must expose the actual value to the model.
  const [wrong] = await scenario([
    run(`from docx import Document
d = Document()
d.add_paragraph("总计 188.50")
d.save('/output/control.docx')`),
    publish("control.docx", "188.50"),
  ], project.id, [], true);
  const control = await parseFile(await download(wrong), wrong.name, AbortSignal.timeout(70000));
  assert.equal(control.blocks[0].body.trim(), "总计 188.50");
  assert.ok(!control.blocks.some(block => block.body.includes("120.50")));
  console.log("Publish read-back surfaced the incorrect total in the DOCX control");
  const attached = "/tmp/artifact-inputs/" + pdf.id + "/" + pdf.name;
  await scenario([
    tool("read", { name: index(attached) }, '"pages":2'),
    tool("read", { name: index(attached).replace("index.json", "1.jsonl") }, "120.50"),
  ], project.id, [pdf.id]);
  console.log("Project PDF attachment and extracted text verified");
  await upload("月报.docx", original);
  await upload("月报.pdf", report);
  const [revision] = await scenario([
    tool("import_workspace_file", { name: word.name }, '"tables":1'),
    tool("import_workspace_file", { name: pdf.name }, '"pages":2'),
    tool("read", { name: index(input(word.name)) }, "1.jsonl"),
    tool("read", { name: index(input(pdf.name)).replace("index.json", "1.jsonl") }, "已排除取消订单"),
    run(`
from docx import Document
import json
parts=json.load(open('${index(input(word.name))}'))['files']
rows=[json.loads(line) for path in parts for line in open(path)]
assert any(r['locator'].get('row')==3 and '120.50' in r['body'] for r in rows)
d=Document('/tmp/workspace-inputs/月报.docx')
d.paragraphs[1].text='已复核'
d.tables[0].cell(2,0).text='实收总计'
d.save('/output/复核.docx')`),
    publish("复核.docx"),
  ]);
  const edited = await download(revision);
  python(`
from docx import Document
import io, sys
d=Document(io.BytesIO(sys.stdin.buffer.read()))
assert d.paragraphs[0].text == '部门月报' and d.paragraphs[1].text == '已复核'
assert [[c.text for c in r.cells] for r in d.tables[0].rows] == [['甲','100.50'],['乙','20.00'],['实收总计','120.50']]`, edited);
  assert.deepEqual(await download(word), original);
  assert.deepEqual(Buffer.from(await (await http("/api/workbench/files?name=" + encodeURIComponent(word.name), ownerA)).arrayBuffer()), original);
  console.log("Word table and paragraph revision, PDF page lookup and unchanged originals verified");
  const scan = python(`
from PIL import Image, ImageDraw, ImageFont
import sys
im=Image.new('RGB',(900,300),'white')
ImageDraw.Draw(im).text((60,90),'订单金额 120.50',font=ImageFont.truetype('${font}',64),fill='black')
import io
buf=io.BytesIO()
im.save(buf,format='PDF',quality=95)
sys.stdout.buffer.write(buf.getvalue())`);
  await upload("扫描.pdf", scan);
  await scenario([
    tool("import_workspace_file", { name: "扫描.pdf" }, '"ocr":[1]'),
    tool("read", { name: index(input("扫描.pdf")).replace("index.json","1.jsonl") }, "120.50"),
    tool("import_artifact", { name: revision.name }, '"tables":1'),
  ]);
  console.log("Scanned PDF OCR and Word reimport verified");
  await upload("broken.docx", Buffer.from("PK\x03\x04not a document"));
  const failed = await scenario([
    tool("import_workspace_file", { name: "broken.docx" }, "invalidDocument"),
    bash("printf '%%PDF-broken' > /output/broken.pdf"),
    tool("publish_artifact", { name: "broken.pdf", path: "/output/broken.pdf" }, "invalidDocument"),
  ]);
  assert.equal(failed?.length ?? 0, 0);
  console.log("Corrupt office documents rejected without publication");
  return { word, pdf };
}
