// Offline only. A plan selects evidence; it cannot specify commands, URLs or credentials.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { memory, mockMemory, pairs } from "../src/admin/offline-evaluation.js";
import { memorySuite } from "../src/admin/memory-report.js";
import { knowledgeReport, knowledgeSuite } from "../src/admin/knowledge-report.js";
import { caseKey } from "../src/admin/evaluation.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const ids = (n) => Array.from({ length: n }, (_, i) => String(i + 1).padStart(2, "0"));
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const full = ids(40);


function receipt(folder, route, items) {
  return JSON.parse(
    execFileSync("python3", ["scripts/w7/report.py", folder, route, ...items], { cwd: root, encoding: "utf8" }),
  );
}

function mockKnowledge(items) {
  const folder = mkdtempSync(join(tmpdir(), "w7-retest-"));
  try {
    const save = (file, data) => writeFileSync(join(folder, file + ".json"), JSON.stringify(data), { flag: "wx" });
    const questions = readFileSync(join(root, "docs/plan/W7-评测基线/questions.txt"), "utf8")
      .trim()
      .split("\n")
      .map((s) => s.split("|")[1]);
    save("config", { dataset: "vue", questions: hash(questions), model: "glm-5.3-flash", commit: "0000000" });
    save("B", { assist: false, pages: [] });
    const ref = (doc, start) => ({ path: doc + ".md", locator: { start, end: start }, cited: true });
    for (const id of items) {
      assert(["24", "32"].includes(id), "Only W7 24 and 32 have mock fixtures");
      save("B" + Number(id), {
        i: Number(id),
        status: "completed",
        hints: [],
        usage: { totalTokens: 0 },
        refs: id === "24" ? [ref("R14", 141), ref("P13", 17)] : [ref("V56", 15)],
      });
    }
    return receipt(folder, "B", items);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const [action, planFile, input, version, batch, output, ...extra] = process.argv.slice(2);
assert(
  output && !extra.length && ["mock", "memory", "w7"].includes(action),
  "Usage: node scripts/evaluation-retest.mjs mock|memory|w7 plan.json|all-B|all-C input|- vX.Y.Z batch output.json",
);
const plan = /^all-[BC]$/.test(planFile)
  ? { suite: knowledgeSuite, items: full, route: planFile.at(-1) }
  : json(planFile);
const { suite, items, route } = plan;
const allowed = suite === memorySuite ? pairs.map(caseKey) : full;
assert(
  [memorySuite, knowledgeSuite].includes(suite) &&
    Array.isArray(items) &&
    items.length &&
    new Set(items).size === items.length &&
    items.every((id) => allowed.includes(id)),
  "Invalid retest plan",
);
assert(suite === memorySuite || ["B", "C"].includes(route));
const mock = action === "mock";
const meta = { version, batch: Number(batch), mode: mock ? "mock" : "local" };
if (mock) {
  assert(input === "-" && (suite === memorySuite || route === "B"));
  meta.revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}
let report;
if (suite === memorySuite) {
  assert(mock || action === "memory");
  const data = mock ? await mockMemory(items) : json(input);
  if (!mock) {
    assert(
      data.mode === "local" && data.suite === suite && data.questions && data.rubric,
      "Require fresh local scored receipts and fingerprints",
    );
    assert(data.batch === meta.batch && data.version === version, "Wrong receipt batch");
  }
  report = memory({ ...data, ...meta }, items);
} else {
  assert(mock || action === "w7");
  const data = mock ? mockKnowledge(items) : receipt(input, route, items);
  report = knowledgeReport({ ...data, ...meta, suite, route, rubric: "vue-anchors-v1" });
}
for (const k of ["questions", "anchors", "rubric", "corpusContent"]) {
  if (!mock && plan[k] && plan[k] !== report[k]) throw Error("Different or missing " + k);
}
const body = JSON.stringify(report, null, 2) + "\n";
assert(Buffer.byteLength(body) <= 65536);
writeFileSync(output, body, { mode: 0o600, flag: "wx" });
console.log(report.suite, report.mode, items.length, "items exported");
