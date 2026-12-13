// Replay locally captured public Wiki trials. Never writes pages or logs excerpts.
// A capture is {answer: <choice>, input: <serialized user message>}.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkPage } from "../../src/knowledge/wiki-worker.js";

const dir = process.argv[2];
if (!dir) throw Error("Expected a directory of local Wiki captures");
const files = (await readdir(dir)).filter((name) => /^invalid-\d+\.json$/.test(name));
if (!files.length) throw Error("No Wiki captures");
function valid(answer, samples) {
  try {
    checkPage(answer, samples);
    return true;
  } catch (e) {
    if (e.message !== "invalid") throw e;
    return false;
  }
}
const counts = { total: files.length, valid: 0, excessOnly: 0, combinedIdsOnly: 0, other: 0 };
for (const file of files) {
  const { answer, input } = JSON.parse(await readFile(join(dir, file), "utf8"));
  const samples = JSON.parse(input);
  if (valid(answer, samples)) {
    counts.valid++;
    continue;
  }
  let page;
  try {
    page = JSON.parse(answer.message.content);
  } catch {
    counts.other++;
    continue;
  }
  if (!Array.isArray(page?.facts) || !page.facts.length) {
    counts.other++;
    continue;
  }
  // Validate every fact against its own excerpt, including the tail. No truncation.
  const validOne = (f) => valid({ ...answer, message: { content: JSON.stringify({ ...page, facts: [f] }) } }, samples);
  const rejected = page.facts.filter((f) => !validOne(f));
  if (page.facts.length > 8 && !rejected.length) counts.excessOnly++;
  else if (
    page.facts.length <= 8 &&
    rejected.length &&
    rejected.every(
      (f) =>
        /^S\d+(?:[,-]S\d+)+$/.test(f?.source) && f.source.split(/[,-]/).every((id) => validOne({ ...f, source: id }))
    )
  )
    counts.combinedIdsOnly++;
  else counts.other++;
}
console.log(JSON.stringify(counts));
