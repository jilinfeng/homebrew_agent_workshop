// W7 evidence coverage is independent of any judgement about answer content.
export const knowledgeSuite = "w7-vue-40-v1";
const count = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;
function check(ok) {
  if (!ok) throw new Error("Invalid W7 evaluation report");
}
function fields(value, allowed) {
  check(
    value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((k) => allowed.includes(k)),
  );
}

export function knowledgeReport(data) {
  fields(data, [
    "suite",
    "version",
    "revision",
    "mode",
    "batch",
    "model",
    "route",
    "rubric",
    "questions",
    "anchors",
    "corpusContent",
    "cases",
  ]);
  check(
    data.suite === knowledgeSuite &&
      typeof data.version === "string" &&
      /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(data.version),
  );
  check(typeof data.revision === "string" && /^[a-f0-9]{7,40}$/.test(data.revision));
  check(["local", "production", "mock"].includes(data.mode) && count(data.batch) && data.batch > 0);
  check(data.model === "glm-5.3-flash" && ["B", "C"].includes(data.route) && data.rubric === "vue-anchors-v1");
  for (const key of ["questions", "anchors", "corpusContent"]) {
    if (key === "questions" || key in data) check(typeof data[key] === "string" && /^[a-f0-9]{64}$/.test(data[key]));
  }
  check(Array.isArray(data.cases) && data.cases.length === 40);
  const seen = new Set();
  for (const row of data.cases) {
    const keys = ["id", "status"];
    check(row && typeof row === "object");
    check(typeof row.id === "string" && /^(0[1-9]|[1-3]\d|40)$/.test(row.id) && !seen.has(row.id));
    seen.add(row.id);
    if (row.status === "pending") {
      fields(row, keys);
      continue;
    }
    keys.push("ms", "tokens");
    for (const k of ["ms", "tokens"]) {
      if (row.status !== "error" || k in row) check(row[k] === null || count(row[k]));
    }
    if (row.status === "error") {
      fields(row, [...keys, "reason"]);
      check(!("reason" in row) || ["failed", "cancelled", "unknown", "timeout", "budget"].includes(row.reason));
      continue;
    }
    check(row.status === "completed");
    if (+row.id <= 32) {
      keys.push("read", "cited");
      check(typeof row.read === "boolean" && typeof row.cited === "boolean" && (!row.cited || row.read));
    }
    fields(row, [...keys, "review"]);
    if ("review" in row) {
      fields(row.review, ["source", "result"]);
      check(["ai", "human"].includes(row.review.source) && ["pass", "fail"].includes(row.review.result));
    }
  }
  return { ...data, cases: [...data.cases].sort((a, b) => a.id.localeCompare(b.id)) };
}

export function knowledgeStats(report) {
  const executed = report.cases.filter((r) => r.status !== "pending");
  const done = executed.filter((r) => r.status === "completed");
  const positive = done.filter((r) => +r.id <= 32);
  const negative = done.filter((r) => +r.id > 32);
  const durations = done
    .map((r) => r.ms)
    .filter(count)
    .sort((a, b) => a - b);
  const known = executed.map((r) => r.tokens).filter(count);
  return {
    completed: done.length,
    errors: executed.length - done.length,
    positive: positive.length,
    read: positive.filter((r) => r.read).length,
    cited: positive.filter((r) => r.cited).length,
    reviewed: positive.filter((r) => r.review).length,
    correctCited: positive.filter((r) => r.cited && r.review?.result === "pass").length,
    negative: negative.length,
    verified: negative.filter((r) => r.review?.result === "pass").length,
    rejected: negative.filter((r) => r.review?.result === "fail").length,
    waiting: negative.filter((r) => !r.review).length,
    p95: durations[Math.ceil(0.95 * durations.length) - 1] ?? null,
    samples: durations.length,
    tokens: known.length ? known.reduce((sum, t) => sum + t, 0) : null,
    missing: executed.length - known.length,
  };
}

export function compareKnowledge(base, target) {
  const prior = new Map(base?.cases.map((r) => [r.id, r]));
  return target.cases.map((row) => {
    const before = prior.get(row.id);
    const diffs = [];
    if (row.status === "completed" && before?.status === "completed") {
      for (const [key, label] of [
        ["read", "读取"],
        ["cited", "引用"],
      ]) {
        if (row[key] != null) diffs.push({ label, from: before[key], to: row[key] });
      }
      if (row.review && row.review.source === before.review?.source) {
        diffs.push({ label: "内容复核", from: before.review.result === "pass", to: row.review.result === "pass" });
      }
    }
    const changed = diffs.filter((d) => d.from !== d.to);
    const change = !diffs.length
      ? "unpaired"
      : changed.some((d) => !d.to)
        ? "regressed"
        : changed.length
          ? "improved"
          : "same";
    return { row, before, change, changed };
  });
}
