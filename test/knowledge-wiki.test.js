import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPage } from "../src/knowledge/wiki-worker.js";
import { applyCorrection } from "../src/knowledge/wiki.js";
import { markdown } from "../src/knowledge/index.js";
test("wiki pages reject invented and truncated quotations, including wrong source IDs", () => {
  const samples = [{ id: "S1", body: "免收三次", ref: { ordinal: 0 } }];
  const choice = (source, quote) => ({
    finish_reason: "stop",
    message: {
      content: JSON.stringify({ title: "政策", aliases: ["ABC"], facts: [{ source, quote, summary: "三次" }] }),
    },
  });
  const good = choice("S1", "免收三次");
  assert.equal(checkPage(choice("S1"), samples).facts[0].quote, samples[0].body);
  const overflow = JSON.parse(good.message.content);
  overflow.facts = Array(9).fill(overflow.facts[0]);
  assert.throws(() => checkPage({ ...good, message: { content: JSON.stringify(overflow) } }, samples), /invalid/);
  const wrapped = { ...good, message: { content: "```json\n" + good.message.content + "\n```\n" } };
  assert.deepEqual(checkPage(wrapped, samples), checkPage(good, samples));
  assert.throws(
    () => checkPage({ ...good, message: { content: "preface" + wrapped.message.content } }, samples),
    /invalid/
  );
  assert.deepEqual(checkPage(good, samples).facts[0].ref, samples[0].ref);
  assert.deepEqual(applyCorrection({ content: checkPage(good, samples), blocked: ["ａｂｃ"] }).content.aliases, []);
  for (const bad of [choice("S2", "免收三次"), choice("S1", "免收五次"), { ...good, finish_reason: "length" }])
    assert.throws(() => checkPage(bad, samples), /invalid/);
  assert.throws(() => markdown(Buffer.from("<!-- W7-derived -->\n# Wiki"), "wiki.md"), /derivedWiki/);
});
