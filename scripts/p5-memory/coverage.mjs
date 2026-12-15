// Offline intake diagnostic for the fixed synthetic 12-case suite. Report
// candidate presence only. A signal is not evidence of a successful write.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { candidate } from "../../src/capabilities/memory-extraction.js";
import { signalFor } from "../../src/capabilities/memory-semantic.js";

const rows = [];
for (let i = 1; i <= 12; i++) {
  const id = String(i).padStart(2,"0");
  const name = "qf-memory-" + id;
  const sample = JSON.parse(await readFile(join(process.argv[2] ?? "eval/cases",name + ".json"), "utf8"));
  assert.equal(sample.id,name);
  // S1 contains a prerequisite. 07 and 09 introduce the default later.
  const target = ["07","09"].includes(id) ? "A3" : "S1";
  const session = sample.sessions.find(s => s.turns.some(t => t.id === target));
  if (!session) {
    assert.ok(["01","06"].includes(id));
    continue;
  }
  const { content } = session.turns.find(t => t.id === target);
  const project = id === "04" ? session.scope : null;
  rows.push({ id, turn:target, basic:!!candidate(content,project), semantic:!!signalFor(content,project,project) });
}
assert.equal(rows.length,10);
console.table(rows);
