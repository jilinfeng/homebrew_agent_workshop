import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compareCases, memoryReport, summarize } from "../src/admin/memory-report.js";

const sample = mode => JSON.parse(readFileSync(new URL("../docs/plan/评测样例/075-" + mode + ".json", import.meta.url)));
test("memory report keeps incomplete pairs out of comparisons, counts failed setup and forbidden output", () => {
  const base = memoryReport(sample("local"));
  const live = memoryReport(sample("production"));
  assert.deepEqual(summarize(live), { executed: 22, passed: 13, precondition: 7, prohibited: 1, calls: 168, organizer: 15, tokens: 282024 });
  assert.equal(summarize(live,"semantic").passed,11);
  assert.equal(summarize(live,"basic").passed,2);
  assert.equal(summarize(base).calls,167);
  assert.equal(summarize(base).tokens,162341);
  const changes = compareCases(base,live);
  assert.deepEqual(changes.filter(r => r.change === "unpaired").map(r => r.row.id),["02","02"]);
  assert.deepEqual(changes.filter(r => r.change === "improved").map(r => r.row.id),["04"]);
  assert.equal(compareCases(live,base).filter(r => r.change === "regressed").length,1);
  assert.equal(live.cases.find(r => r.id === "09" && r.arm === "basic").prohibited,true);
});
test("report allowlist strips private content and rejects malformed, incomplete or inconsistent pairs", () => {
  const data = sample("local");
  data.secret = data.cases[0].prompt = "private input";
  assert.ok(!JSON.stringify(memoryReport(data)).includes("private input"));
  for (const patch of [{id:"02"},{arm:"other"},{calls:-1},{organizer:100},{points:[15,30,15,20,19]},
    {status:"pending"},{status:"precondition"},{prohibited:true},{status:"failed"}]) {
    const bad = sample("local");
    Object.assign(bad.cases[0],patch);
    assert.throws(() => memoryReport(bad));
  }
  assert.throws(() => memoryReport({...data, cases:data.cases.slice(1)}));
  assert.throws(() => memoryReport({...data, revision:"private"}));
});
