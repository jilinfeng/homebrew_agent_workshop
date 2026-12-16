import { rankRows } from "../../src/knowledge/query.js";
import { fuse } from "../../src/knowledge/retrieve.js";
import { terms, markdown, postings } from "../../src/knowledge/index.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import catalog from "../../src/admin/evaluation-catalog.json" with { type: "json" };
const sha = (data) => createHash("sha256").update(data).digest("hex");
const zip = ".w7-runs/baseline/W7-GLM.zip";
const files = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" })
  .split("\n")
  .filter((p) => p.match(/^corpus\/[A-Z]\d+\.md$/));
const hashes = [];
const blocks = files.flatMap((f) => {
  const p = f.slice(7);
  const buffer = execFileSync("unzip", ["-p", zip, f]);
  hashes.push([p, sha(buffer)]);
  return postings(markdown(buffer, p), p).blocks.map((b) => ({ ...b, document_id: p.slice(0, -3), revision_id: p }));
});
const avg = blocks.reduce((n, b) => n + b.length, 0) / blocks.length;
const questions = readFileSync("docs/plan/W7-评测基线/questions.txt", "utf8").split("\n");
assert.equal(sha(JSON.stringify(hashes.sort())), catalog.knowledge.corpusContent);
const anchors = readFileSync("docs/plan/W7-评测基线/anchors.txt", "utf8");
assert.equal(sha(anchors), catalog.knowledge.anchors);
assert.equal(sha(JSON.stringify(questions.filter(Boolean).map((l) => l.split("|")[1]))), catalog.knowledge.questions);
for (const n of [23, 32]) {
  const q = questions[n - 1].split("|")[1];
  function rank(k, sections) {
    let w = terms(k);
    return rankRows(
      blocks.filter((b) => w.some((t) => b.terms[t])).map((b) => ({ ...b, total: blocks.length, avg })),
      k,
      { sections, question: q, needHeadings: true },
    );
  }
  const base = rank(q, false);
  const keys = n === 23 ? "key template v-for ref" : "useTemplateRef ref Vue 3.5 组合式 API";
  // Stress the first seven results with different model expansion terms.
  const variants = [
    q,
    keys,
    keys.split(" ")[0],
    n === 32 ? "useTemplateRef v-for refs 数组 3.5 前的用法" : "template v-for 标签",
  ];
  for (const k of variants) {
    const extra = rank(k, true);
    const hits = fuse(base, extra, [...new Set(base.map((r) => r.document_id))].slice(0, 3));
    assert(hits.length <= 7);
    for (const group of anchors.split("\n")[n - 1].split(" ")) {
      assert(
        group.split(",").some((anchor) => {
          const [id, line] = anchor.split(":");
          return hits.some((hit) => {
            if (hit.document_id !== id) return false;
            const { start, end } = blocks.find((b) => b.document_id === id && b.ordinal === hit.ordinal).locator;
            return start <= +line && +line <= end;
          });
        }),
        "Missing evidence for question " + n,
      );
    }
  }
  console.log("Original source coverage verified", n, variants.length, "query variants");
}
