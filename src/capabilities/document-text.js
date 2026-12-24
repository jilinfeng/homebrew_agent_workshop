import { createHash } from "node:crypto";
import { parseFile } from "../knowledge/parser.js";
import { isDocument, officeLimit } from "../workbench/office.js";

export function documentIndex({ path, format }) {
  if (!isDocument(format)) return;
  const id = createHash("sha256").update(path).digest("hex").slice(0, 24);
  return "/tmp/document-text/" + id + "/index.json";
}

// Preserve W7 locators, including page and table row numbers. Never send page images
// or the whole document to the model. Each part fits a single sandbox read.
export function textParts(blocks) {
  const parts = [];
  let size = 0;
  let part = "";
  let partBytes = 0;
  for (const { locator, body } of blocks) {
    const chars = Array.from(body);
    for (let offset = 0; offset < chars.length; offset += 8000) {
      const line = JSON.stringify({ locator, body: chars.slice(offset, offset + 8000).join("") }) + "\n";
      const lineBytes = Buffer.byteLength(line);
      size += lineBytes;
      if (size > officeLimit) throw new Error("Extracted text exceeds 1 MiB. Split the document and retry.");
      if (partBytes + lineBytes > 60 * 1024) {
        parts.push(part);
        part = "";
        partBytes = 0;
      }
      part += line;
      partBytes += lineBytes;
    }
  }
  if (part) parts.push(part);
  return parts;
}

export async function inspectDocument(bytes, format, signal) {
  const header = format === "pdf" ? "%PDF-" : "PK\x03\x04";
  if (bytes.length > officeLimit || bytes.toString("latin1", 0, header.length) !== header) {
    throw new Error("Invalid " + format.toUpperCase() + " file or size exceeds 1 MiB");
  }
  const { blocks, coverage, issue } = await parseFile(bytes, "input." + format, signal);
  if (!blocks.length) throw new Error("No readable text. Check for blank pages or illegible scans.");
  return { blocks, coverage, issue };
}

// Bounded evidence, not a correctness verdict. Keep the location for targeted checks.
export function readBackSample(blocks) {
  let left = 800;
  const sample = [];
  let truncated = false;
  for (const { locator, body } of blocks) {
    if (sample.length === 12 || !left) {
      truncated = true;
      break;
    }
    const chars = Array.from(body.slice(0, left * 2)).slice(0, left);
    const text = chars.join("");
    sample.push({ locator, text });
    left -= chars.length;
    if (text.length < body.length) truncated = true;
  }
  return { sample, truncated };
}
