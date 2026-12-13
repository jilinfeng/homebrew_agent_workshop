import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFile, validateParsed } from "../src/knowledge/parser.js";
test("binary extraction rejects holes, wrong coordinates, bad images and unsupported legacy formats", async () => {
  const data = {
    coverage: { pages: 2, missing: [], uncertain: [], ocr: [] },
    blocks: [{ body: "text", heading: "title", locator: { kind: "page", page: 1 } }],
    images: [
      { page: 1, jpeg: "/9j/" },
      { page: 2, jpeg: "/9j/" },
    ],
  };
  assert.throws(() => validateParsed("test.pdf", data), /invalidDocument/);
  data.coverage.missing.push(2);
  assert.equal(validateParsed("test.pdf", data).issue, "partialCoverage");
  assert.throws(() => validateParsed("test.pptx", data), /invalidKnowledgeLocator/);
  data.images[0].jpeg = "https://example.test/";
  assert.throws(() => validateParsed("test.pdf", data), /invalidDocument/);
  await assert.rejects(parseFile(Buffer.of(0), "test.doc"), /convertLegacy/);
  await assert.rejects(parseFile(Buffer.of(0), "test.ppt"), /convertLegacy/);
});
