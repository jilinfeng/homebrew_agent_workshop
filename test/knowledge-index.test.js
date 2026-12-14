import test from "node:test";
import assert from "node:assert/strict";
import { bm25, clip, markdown, posting, postings, terms } from "../src/knowledge/index.js";

test("truncated headings and query text remain valid Unicode for PostgreSQL JSONB", () => {
  for (const limit of [50, 80, 140, 180, 320, 3000]) {
    const prefix = "a".repeat(limit - 1);
    assert.equal(clip(prefix + "😀", limit), prefix);
    assert.equal(clip(prefix + "😀", limit + 1), prefix + "😀");
  }
  const heading = "a".repeat(179) + "😀";
  const parsed = markdown(Buffer.from("# " + heading), "a.md");
  assert.ok(parsed.title.isWellFormed());
  assert.ok(parsed.blocks[0].heading.isWellFormed());
  assert.equal(parsed.blocks[0].body, "# " + heading);
});

test("production Markdown preserves long lines, hierarchy, code and physical source offsets", () => {
  const long = "条款".repeat(650);
  const parsed = markdown(
    Buffer.from(["# 标题", "## 协议", "~~~txt", "# 示例", "~~~", long, "例外", ""].join("\r\n")),
    "a.md"
  );
  assert.equal(parsed.title, "标题");
  const part = parsed.blocks.find((b) => b.body.includes(long));
  assert.ok(part);
  assert.equal(part.heading, "标题 / 协议");
  assert.ok(part.locator.start <= 6 && part.locator.end >= 6);
  assert.equal(parsed.blocks.at(-1).locator.end, 7);
  assert.equal(postings(parsed, "a.md").blocks.length, parsed.blocks.length);
  assert.throws(() => markdown(Buffer.from([255]), "a.md"), /invalidEncoding/);
  assert.throws(() => postings(markdown(Buffer.alloc(0), "a.md"), "a.md"), /emptyDocument/);
});

test("BM25 normalizes identifiers, preserves values and supports Chinese bigrams", () => {
  assert.deepEqual(terms("客户分级"), ["客户", "户分", "分级"]);
  const tokens = terms("V３.５ AS-1400 storeToRefs()");
  assert.ok(["v3.5", "as-1400", "storetorefs"].every((t) => tokens.includes(t)));
  const rows = ["客户分级", "客户分级制度与范围", "客户编号"].map(posting);
  const scores = bm25(rows, "客户分级", 3, 5);
  assert.equal(scores[0], 1);
  assert.ok(scores[1] > scores[2]);
  assert.equal(posting("__proto__").terms.__proto__, 1);
});

test("oversized Markdown and Office evidence fits the byte budget without dropping boundaries", () => {
  const phrase = "特殊例外" + "限".repeat(156);
  const body = "甲".repeat(1364) + phrase + "😀".repeat(9000) + "。\n尾部条款";
  for (const locator of [{kind:"lines",start:7,end:8}, {kind:"page",page:2}, {kind:"cell",table:1,row:3,column:2}]) {
    const { blocks } = postings({title:"制度",blocks:[{body,heading:"条件",locator}]},"制度");
    assert.ok(blocks.length > 1);
    assert.ok(blocks.every((b,i) => b.ordinal === i && b.origin === 0 && b.body.isWellFormed() && Buffer.byteLength(b.body) <= 4096));
    assert.ok(blocks.some((b) => b.body.includes(phrase)));
    assert.ok(blocks.at(-1).body.endsWith("尾部条款"));
    assert.deepEqual(blocks.at(-1).locator,locator);
  }
});
