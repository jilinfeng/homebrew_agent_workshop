import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { hash, task } from "./cases.mjs";
const [dir, revision, ...selection] = process.argv.slice(2);
assert.match(revision, /^[a-f0-9]{40}$/);
const read = (name) => readFileSync(join(dir, name), "utf8");
assert(!existsSync(join(dir, "pending.json")), "Unsettled model request");
const ids = selection.length ? selection : ["W01", "W02", "W03"];
assert(
  ids.every((id) => /^W0[1-3]$/.test(id)) && new Set(ids).size === ids.length,
);
const usage = read(selection.length ? "calls.jsonl" : "usage.jsonl")
  .split("\n")
  .filter(Boolean)
  .map(JSON.parse)
  .map((c) => (selection.length ? { ...c, H: c.arm } : c));
assert(usage.every((x) => ids.includes(x.H)));
const mode = usage.length ? "live" : "mock";
const output = join(dir, "results");
mkdirSync(output, { recursive: true });
const totals = { requests: usage.length, input: 0, output: 0 };
const cases = ids.map((id) => {
  const r = JSON.parse(read(id + ".json"));
  const trace = JSON.parse(read(id + ".trace"));
  const calls = usage.filter((x) => x.H === id);
  const t = task(id, id === "W01" ? JSON.parse(read("logs.json")) : null);
  assert.equal(r.taskDigest, hash(JSON.stringify(t)));
  assert.equal(r.mode, mode);
  assert.equal(r.id, id);
  assert.equal(trace.length, r.turns);
  const details = { requests: calls.length };
  if (mode === "live") {
    assert(calls.length > 0);
    for (const k of ["input", "output"]) {
      const n = calls.reduce((a, c) => a + c[k], 0);
      assert.equal(
        n,
        trace.reduce((a, x) => a + x.usage[k], 0),
      );
      details[k] = n;
      totals[k] += n;
    }
    details.tools = calls.flatMap((x) => x.tools);
  }
  const attached = trace.flatMap((x) => x.artifacts);
  assert.equal(attached.length, r.downloads.length);
  attached.forEach((a, i) => {
    assert.match(a.id, /^[0-9a-f-]{36}$/);
    const bytes = readFileSync(join(dir, id + "-" + a.id + ".download"));
    assert.deepEqual(r.downloads[i], { name: a.name, hash: hash(bytes) });
    assert.equal(hash(bytes), a.sha256);
    if (a.name === t.name && attached.length === 1)
      writeFileSync(join(output, t.name), bytes);
  });
  const warnings = [];
  const sandbox = read(id + "/sandbox");
  if (/^bash ok (?!0$)-?\d+$/m.test(sandbox)) warnings.push("nonzeroCommand");
  if (
    attached.some(
      (a) =>
        a.sourcePath?.startsWith("/tmp/") &&
        trace.at(-1).answer?.includes("](/work/" + a.name + ")"),
    )
  )
    warnings.push("temporaryFileLinkedAsProject");
  return { ...r, ...details, warnings, passed: r.issues.length === 0 };
});
if (!selection.length)
  assert(
    totals.requests <= 50 && totals.input <= 300000 && totals.output <= 50000,
  );
const report = {
  suite: "w8-pilot-v1",
  revision,
  version: selection.length ? process.env.W8_VERSION : "v"+JSON.parse(readFileSync("package.json", "utf8")).version,
  mode,
  model: mode === "live" ? "deepseek-flash" : "fixture",
  sandbox: "local-docker-chat",
  totals,
  passed: cases.filter((c) => c.passed).length,
  cases,
};
writeFileSync(
  join(output, "report.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(mode, report.passed, "/ " + ids.length, totals);
