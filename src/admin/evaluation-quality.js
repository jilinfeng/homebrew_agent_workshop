import { agentSuite } from "./agent-suite.js";
import { caseKey } from "./evaluation.js";
import { memorySuite } from "./memory-report.js";

export function reviewAxis(row) {
  if (row.arm) return row.points && ["02", "08", "12"].includes(row.id) ? "facts" : null;
  if (row.status !== "completed") return null;
  return Number(row.id) > 32 ? "abstention" : "answer";
}

export function reviewCounts(report, axis) {
  const counts = { pass: 0, fail: 0, pending: 0 };
  for (const row of report.cases) {
    if (reviewAxis(row) !== axis) continue;
    counts[(row.arm ? row.facts : row.review)?.result ?? "pending"]++;
  }
  return counts;
}

export function retestUrl(report, selected) {
  const suite = report.suite === agentSuite ? "agent" : report.suite === memorySuite ? "memory" : "knowledge";
  const ids = report.cases.filter((r) => r.status !== "pending" && selected.includes(caseKey(r))).map((r) => r.id);
  if (!ids.length || report.mode === "mock" || !report.id) return null;
  return (
    "/admin/evaluations?" +
    new URLSearchParams({
      suite,
      base: report.id,
      retest: [...new Set(ids)].join(","),
    }) +
    "#live-job"
  );
}

// Reimports and review-only copies cannot establish independent executions.
export function stability(target, reports) {
  if (target.suite === agentSuite || target.mode === "mock" || target.suite === memorySuite) return [];
  const fields = [
    "suite",
    "mode",
    "revision",
    "version",
    "model",
    "route",
    "questions",
    "rubric",
    "corpusContent",
    "anchors",
  ];
  const batches = new Set(),
    receipts = new Set(),
    results = new Map();
  for (const report of [target, ...reports]) {
    if (fields.some((k) => !target[k] || target[k] !== report[k]) || batches.has(report.batch)) continue;
    const receipt = JSON.stringify(report.cases.map(({ review, ...row }) => row));
    if (receipts.has(receipt)) continue;
    receipts.add(receipt);
    batches.add(report.batch);
    for (const row of report.cases) {
      if (+row.id > 32 || row.status === "pending") continue;
      const item = results.get(row.id) ?? {
        id: row.id,
        runs: 0,
        read: 0,
        cited: 0,
        errors: 0,
      };
      item.runs++;
      if (row.status === "error") item.errors++;
      else {
        if (row.read) item.read++;
        if (row.cited) item.cited++;
      }
      results.set(row.id, item);
    }
  }
  return [...results.values()].filter((r) => r.runs > 1);
}
