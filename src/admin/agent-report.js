import { createHash } from "node:crypto";
import catalog from "./evaluation-catalog.json" with { type: "json" };
import { agentSuite, agentIds, agentTasks, agentTools, agentIssues, agentWarnings } from "./agent-suite.js";

function check(value) {
  if (!value) throw Error("Invalid W8 report");
}
function count(n) {
  check(Number.isSafeInteger(n) && n >= 0 && n <= 2147483647);
  return n;
}
function codes(list, allowed) {
  check(Array.isArray(list) && list.length <= 1000 && list.every((x) => typeof x === "string" && allowed.includes(x)));
  return list;
}

// Only retain enumerated diagnostics and hashes, never raw replies, paths or tool arguments.
export function agentReport(raw, version = raw.version) {
  const mock = raw.mode === "mock";
  check(
    raw.suite === agentSuite && (mock || raw.mode === "live") && raw.model === (mock ? "fixture" : catalog.agent.model),
  );
  check(
    typeof version === "string" &&
      /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version) &&
      (!raw.version || raw.version === version),
  );
  check(
    typeof raw.revision === "string" && /^[a-f0-9]{40}$/.test(raw.revision) && raw.sandbox === catalog.agent.sandbox,
  );
  check(
    (raw.rubric ?? catalog.agent.rubric) === catalog.agent.rubric &&
      (raw.questions ?? catalog.agent.questions) === catalog.agent.questions,
  );
  check(Array.isArray(raw.cases) && raw.cases.length > 0 && raw.cases.length <= 3);
  const seen = new Set(),
    totals = { requests: 0, input: 0, output: 0 };
  for (const c of raw.cases) {
    check(typeof c.id === "string" && agentIds.includes(c.id) && !seen.has(c.id) && c.mode === raw.mode);
    seen.add(c.id);
  }
  const cases = agentIds.map((id) => {
    const c = raw.cases.find((row) => row.id === id);
    if (!c) return { id, status: "pending" };
    check(c.taskDigest === agentTasks[id].digest && count(c.turns) > 0 && c.turns <= (id === "W03" ? 2 : 1));
    const issues = codes(c.issues, Object.keys(agentIssues)),
      warnings = codes(c.warnings, Object.keys(agentWarnings));
    check(c.passed === (issues.length === 0));
    check(Array.isArray(c.downloads) && c.downloads.length <= 16);
    const downloads = c.downloads.map((a) => {
      check(typeof a.name === "string" && typeof a.hash === "string" && /^[a-f0-9]{64}$/.test(a.hash));
      return {
        name: a.name === agentTasks[id].file ? a.name : null,
        hash: a.hash,
      };
    });
    if (c.passed) check(downloads.length === 1 && downloads[0].name && c.turns === (id === "W03" ? 2 : 1));
    const calls = count(c.requests),
      input = count(c.input ?? 0),
      output = count(c.output ?? 0);
    check(mock ? !calls && !input && !output : calls > 0 && input > 0);
    totals.requests += calls;
    totals.input += input;
    totals.output += output;
    return {
      id,
      status: c.passed ? "passed" : "failed",
      ms: count(c.ms),
      turns: c.turns,
      downloads,
      issues,
      warnings,
      calls,
      input,
      output,
      tokens: input + output,
      tools: codes(c.tools ?? [], agentTools),
      taskDigest: c.taskDigest,
    };
  });
  const passed = cases.filter((x) => x.status === "passed").length;
  check(raw.passed === passed && Object.keys(totals).every((k) => raw.totals?.[k] === totals[k]));
  const data = {
    ...catalog.agent,
    version,
    revision: raw.revision,
    model: raw.model,
    mode: mock ? "mock" : "local",
    cases,
    totals,
    passed,
  };
  return {
    ...data,
    batch: 1,
    receipt: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
  };
}

export async function importAgentReport(pool, report) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('workbench.live.archive'))");
    let { rows } = await client.query(
      "SELECT id FROM workbench_ops.evidence WHERE kind='evaluation' AND report->>'suite'=$1 AND report->>'receipt'=$2",
      [report.suite, report.receipt],
    );
    if (!rows.length) {
      const inserted = await client.query(
        `INSERT INTO workbench_ops.evidence(kind,report)
 SELECT 'evaluation',$1::jsonb||jsonb_build_object('batch',coalesce(max((report->>'batch')::integer),0)+1)
 FROM workbench_ops.evidence WHERE kind='evaluation' AND report->>'suite'=$2 AND report->>'version'=$3 AND report->>'mode'=$4 RETURNING id`,
        [report, report.suite, report.version, report.mode],
      );
      rows = inserted.rows;
    }
    await client.query("COMMIT");
    return rows[0].id;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
