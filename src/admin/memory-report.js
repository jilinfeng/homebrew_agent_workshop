// The fixed 12-pair regression is scored independently for each arm.
export const memorySuite = "memory-12-v1";
export const arms = ["basic", "semantic"];
const weights = [15, 30, 15, 20, 20];
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
function check(ok) {
  if (!ok) throw new Error("Invalid memory regression report");
}

export function memoryReport(input) {
  const { suite, version, revision, mode, batch, model, cases } = input;
  check(suite === memorySuite && typeof version === "string" && /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version));
  check(typeof revision === "string" && /^[a-f0-9]{7,40}$/.test(revision));
  check(["local", "production", "mock"].includes(mode) && count(batch) && batch > 0);
  check(["deepseek-flash", "glm", "qwen"].includes(model));
  check(Array.isArray(cases) && cases.length === 24);
  const hashes = {};
  for (const key of ["questions","rubric"]) {
    if (!(key in input)) continue;
    check(typeof input[key] === "string" && /^[a-f0-9]{64}$/.test(input[key]));
    hashes[key] = input[key];
  }
  const seen = new Set();
  const rows = cases.map(row => {
    const { id, arm, status, calls, organizer, tokens, prohibited, points, facts } = row;
    check(typeof id === "string" && /^(0[1-9]|1[0-2])$/.test(id) && arms.includes(arm));
    check(!seen.has(id + arm));
    seen.add(id + arm);
    if (status === "pending") {
      check([calls, organizer, tokens, prohibited, points, facts].every(x => x === undefined));
      return { id, arm, status };
    }
    check([calls, organizer, tokens].every(count) && organizer <= calls);
    const item = { id, arm, status, calls, organizer, tokens };
    if (status === "precondition") {
      check(points === undefined && prohibited === undefined && facts === undefined);
      return item;
    }
    check(typeof prohibited === "boolean" && Array.isArray(points) && points.length === weights.length);
    check(weights.every((max, i) => points[i] === 0 || points[i] === max));
    const score = points.reduce((a,b) => a + b, 0);
    check(status === (score === 100 && !prohibited ? "passed" : "failed"));
    // A separate fact review cannot change the historical memory rubric.
    if (facts !== undefined) {
      check(facts && ["human","ai"].includes(facts.source) && ["pass","fail"].includes(facts.result));
      item.facts = {source:facts.source,result:facts.result};
    }
    return { ...item, points, prohibited, score };
  });
  // Rebuild the record so extra inputs (including raw text and IDs) never reach storage.
  return { suite, version, revision, mode, batch, model, ...hashes, cases: rows.sort((a,b) =>
    a.id.localeCompare(b.id) || arms.indexOf(a.arm) - arms.indexOf(b.arm)) };
}

export function summarize(report, arm) {
  const rows = report.cases.filter(r => !arm || arm === r.arm);
  const total = key => rows.reduce((sum,r) => sum + (r[key] ?? 0), 0);
  const number = status => rows.filter(r => r.status === status).length;
  return { executed: rows.length - number("pending"), passed: number("passed"),
    precondition: number("precondition"), prohibited: rows.filter(r => r.prohibited).length,
    calls: total("calls"), organizer: total("organizer"), tokens: total("tokens") };
}

export function compareCases(base, target) {
  const prior = new Map(base?.cases.map(row => [row.id + row.arm, row]));
  return target.cases.map(row => {
    const before = prior.get(row.id + row.arm);
    let change = "same";
    if (!before || [row.status, before.status].includes("pending")) change = "unpaired";
    else if (row.status === "passed" && before.status !== "passed") change = "improved";
    else if (row.status !== "passed" && before.status === "passed") change = "regressed";
    else if (before.status !== row.status || before.prohibited !== row.prohibited ||
      before.points?.some((value,i) => value !== row.points[i])) change = "changed";
    return { before, row, change };
  });
}
