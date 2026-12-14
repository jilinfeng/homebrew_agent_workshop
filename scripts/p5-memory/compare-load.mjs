// Re-score every wave, including timeouts. Compare the ordered topic list
// and global preference with the identical question at P5 concurrency 1.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fingerprint } from "./cases.mjs";
import { evaluate } from "./metrics.mjs";

const table = [
  [
    "报告",
    "并发",
    "题数",
    "p50 ms",
    "p95 ms",
    "p99 ms",
    "不可用",
    "可用但选择变化",
    "完全正确",
    "目标到齐",
    "相关多选",
    "无关误选",
    "回复语言",
    "打开文件",
    "检查文件属性",
    "SQL",
    "向量连接",
  ],
];
let reference;
const repeats = (await readdir(process.argv[2]))
  .filter((file) => /^cold[0-9]+[.]json$/.test(file))
  .sort()
  .map((file) => file.slice(0, -5));
for (const name of ["baseline", "acceptance", "fallback", "cold", ...repeats]) {
  const report = JSON.parse(await readFile(join(process.argv[2], name + ".json"), "utf8"));
  assert.equal(report.fingerprint, fingerprint);
  assert.equal(report.vectors, name !== "fallback");
  assert.equal(report.direct, 40);
  assert.equal(report.isolated, 20);
  if (name !== "baseline") assert.equal(report.transitions, true);
  assert.deepEqual(
    report.batches.map((b) => b.concurrency),
    name.startsWith("cold") ? [16] : [1, 4, 8, 16]
  );
  assert.deepEqual(report.rows, report.batches[0].rows);
  for (const { rows, stats, concurrency } of report.batches) {
    const { summary } = evaluate(rows);
    for (const [key, value] of Object.entries(summary)) assert.equal(stats[key], value);
    const times = rows.map((r) => r.ms).sort((a, b) => a - b);
    for (const p of [50, 99]) assert.equal(stats["p" + p], times[Math.ceil((times.length * p) / 100) - 1]);
    if (!reference) {
      assert.equal(summary.unavailable, 0, "need a complete serial reference");
      reference = rows;
    }
    const changes = rows.filter(
      (r, i) =>
        r.available &&
        (r.style !== reference[i].style || JSON.stringify(r.hits) !== JSON.stringify(reference[i].hits))
    );
    if (changes.length)
      console.error(
        name,
        concurrency,
        changes.map((r) => r.id)
      );
    table.push([
      name,
      concurrency,
      rows.length,
      stats.p50,
      stats.p95,
      stats.p99,
      stats.unavailable,
      changes.length,
      stats.exact,
      stats.allTargets,
      stats.extra,
      stats.unrelated,
      stats.style,
      stats.files,
      stats.stats,
      stats.sql,
      stats.vectors,
    ]);
  }
}
process.stdout.write("\uFEFF" + table.map((row) => row.join(",")).join("\r\n") + "\r\n");
