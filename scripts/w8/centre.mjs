import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { task, hash } from "./cases.mjs";
import { agentTasks } from "../../src/admin/agent-suite.js";
import { agentReport } from "../../src/admin/agent-report.js";

export function prepareAgent(dir, plan) {
  assert.equal(hash(readFileSync("scripts/w8/cases.mjs")), plan.rubric);
  assert.equal(
    hash(
      Object.values(agentTasks)
        .map((x) => x.digest)
        .join(""),
    ),
    plan.questions,
  );
  let logs;
  if (plan.items.includes("W01")) {
    const data = execFileSync("python3", ["scripts/w8/logs.py", ".w7-runs/084-research"], {
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(hash(data), "b0e161d0937cef75af09d1b268533bf5946c30d8781d88236b1865cc18bfd02d");
    writeFileSync(dir + "/logs.json", data, { flag: "wx" });
    logs = JSON.parse(data);
  }
  for (const id of plan.items) assert.equal(hash(JSON.stringify(task(id, logs))), agentTasks[id].digest);
}

// Reconciliation is replayable from a completed private job without making any provider calls.
export function scoreAgent(dir, job) {
  assert(!existsSync(dir + "/STOP"));
  execFileSync(process.execPath, ["scripts/w8/report.mjs", dir, job.revision, ...job.plan.items], {
    stdio: "inherit",
    env: { W8_VERSION: job.plan.version },
  });
  const raw = JSON.parse(readFileSync(dir + "/results/report.json", "utf8"));
  const report = agentReport(raw, job.plan.version);
  assert.equal(report.mode, "local");
  assert.deepEqual(
    report.cases.filter((x) => x.status !== "pending").map((x) => x.id),
    job.plan.items,
  );
  for (const k of ["requests", "input", "output"]) assert(report.totals[k] <= job.plan.budget[k]);
  return report;
}
