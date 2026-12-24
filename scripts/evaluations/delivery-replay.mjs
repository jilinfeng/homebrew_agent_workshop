// Explicit outputs from task statements, never inferred from grades or filenames in submissions.
import { readFile, stat, lstat } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import { deliveryChecker } from "../../sandbox/delivery-check.mjs";

const targets = new Map(Object.entries({
  "adaptive-rejection-sampler": ["ars.R", "normal_samples.txt", "exponential_samples.txt"],
  "cancel-async-tasks": ["run.py"],
  "chess-best-move": ["move.txt"],
  "circuit-fibsqrt": ["gates.txt"],
  "code-from-image": ["output.txt"],
  "headless-terminal": ["headless_terminal.py"],
  "largest-eigenval": ["eigen.py"],
  "llm-inference-batching-scheduler": [1, 2].map(i => `task_file/output_data/plan_b${i}.jsonl`),
  "multi-source-data-merger": ["merged_users.parquet", "conflicts.json"],
  "polyglot-c-py": ["polyglot/main.py.c"],
  "polyglot-rust-c": ["polyglot/main.rs"],
  "prove-plus-comm": ["plus_comm.vo"],
  "query-optimize": ["sol.sql"],
  "schemelike-metacircular-eval": ["eval.scm"],
  "sparql-university": ["solution.sparql"],
}));

const [ab5, fla, tri, csv, baseline, p0] = process.argv.slice(2);
const batches = new Map(Object.entries({ ab5, fla, tri }));
const output = [];
async function review(group, task, root) {
  const folder = join(root, task, task);
  const files = join(folder, "files");
  if (!(await stat(files)).isDirectory()) throw new Error(folder);
  const inputs = join(root, "..", "inputs", task);
  if (!(await stat(inputs)).isDirectory()) throw new Error(inputs);
  const check = deliveryChecker();
  const results = [];
  for (const target of targets.get(task)) {
    const snapshot = base => check(async () => {
      let path = base;
      for (const part of target.split("/")) {
        path = join(path, part);
        if ((await lstat(path)).isSymbolicLink()) throw new Error("Unexpected link");
      }
      return path;
    }, target);
    await snapshot(inputs);
    results.push(await snapshot(files));
  }
  const flag = ["missing", "empty", "invalid"].find(status => results.some(r => r.status === status));
  const unchanged = results.some(r => r.changed === false);
  const grade = JSON.parse(await readFile(join(folder, "grade.json"), "utf8"));
  if (!Number.isInteger(grade.rc)) throw new Error(folder);
  output.push([group, task, results.map(r => r.status).join("+"), flag ?? (unchanged ? "unchanged" : "none"), grade.rc === 0 ? 1 : 0,
    results.reduce((sum, r) => sum + (r.bytes ?? 0), 0),
    results.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r)), 0)]);
}

for (const row of parse(await readFile(csv), { bom: true, columns: true })) {
  const [, batch, lane, task] = /^(ab5|fla|tri)\/(a?\d+)-([\w-]+)$/.exec(row["运行编号"]);
  if (!targets.has(task) || task !== row["题目"]) throw new Error(task);
  await review(batch + "/" + lane, task, join(batches.get(batch), lane));
}
for (const [group, root] of [["baseline", baseline], ["p0", p0]]) {
  for (const task of targets.keys()) await review(group, task, root);
}
console.log("group,task,checks,flag,gradePassed,fileBytes,checkBytes");
for (const row of output) console.log(row.join(","));

// Keep the original paired runs separate from the later experiments.
for (const paired of [false, true]) {
  const rows = output.filter(([group]) => ["baseline", "p0"].includes(group) === paired);
  const failures = rows.filter(row => !row[4]);
  const count = flag => failures.filter(row => row[3] === flag).length;
  console.error({ paired, total: rows.length, failed: failures.length,
    missing: count("missing"), empty: count("empty"), invalid: count("invalid"),
    unchanged: count("unchanged"), missed: count("none"),
    falseAlerts: rows.filter(row => row[4] && row[3] !== "none").length });
}
