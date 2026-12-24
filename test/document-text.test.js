import assert from "node:assert/strict";
import test from "node:test";
import { documentIndex, inspectDocument, textParts } from "../src/capabilities/document-text.js";
import { officeFormat } from "../src/workbench/office.js";
import { stageArtifact } from "../src/workbench/artifacts/artifacts.js";

test("office names are confined to a simple basename and keep the artifact filename limit", () => {
  assert.equal(officeFormat("月报 12.DOCX"), "docx");
  assert.equal(officeFormat("扫描.Pdf"), "pdf");
  for (const name of ["../file.pdf", "x.docm", "x.doc", ".bad.docx", "x".repeat(117) + ".pdf"]) {
    assert.equal(officeFormat(name), undefined);
  }
});

test("document text preserves Unicode and page or table locations within sandbox read limits", () => {
  const body = "📄\n中文".repeat(12000);
  const parts = textParts([{ locator: { kind: "page", page: 2 }, body },
    { locator: { kind: "cell", table: 1, row: 2, column: 1 }, body: "甲 | 100.50" }]);
  assert.ok(parts.length > 1 && parts.every(part => Buffer.byteLength(part) <= 65536));
  const rows = parts.join("").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.pop().locator.row, 2);
  assert.ok(rows.every(row => row.locator.page === 2));
  assert.equal(rows.map(row => row.body).join(""), body);
  assert.throws(() => textParts(Array(12).fill({ body })), /Split/);
});

test("document index is stable on resume, separates same-name inputs and skips spreadsheets", () => {
  const file = { path: "/tmp/a/report.pdf", format: "pdf" };
  assert.match(documentIndex(file), /^\/tmp\/document-text\/[a-f0-9]+\/index.json$/);
  assert.equal(documentIndex(file), documentIndex({ ...file }));
  assert.notEqual(documentIndex(file), documentIndex({ ...file, path: "/tmp/b/report.pdf" }));
  assert.equal(documentIndex({ format: "xlsx" }), undefined);
});

test("invalid documents fail before parsing and a missing parser never publishes unchecked bytes", async t => {
  const socket = process.env.W7_PARSER_SOCKET;
  delete process.env.W7_PARSER_SOCKET;
  t.after(() => { if (socket) process.env.W7_PARSER_SOCKET = socket; });
  const signal = new AbortController().signal;
  await assert.rejects(inspectDocument(Buffer.from("not a PDF"), "pdf", signal), /Invalid PDF/);
  await assert.rejects(inspectDocument(Buffer.from("%PDF-test"), "pdf", signal), /parserUnavailable/);
  for (const name of ["wrong.docx", "wrong.pdf"]) {
    assert.throws(() => stageArtifact(new Map(), { name, content: "YWJj", sourcePath: "/tmp/output" }));
  }
});
