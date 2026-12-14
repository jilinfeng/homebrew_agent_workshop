// Recompute the three reports from their raw context selections. Preserve
// individual misses and false positives, including baseline regressions.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fingerprint, probes } from "./cases.mjs";
import { evaluate } from "./metrics.mjs";

const groups = {
  explicit: "明确追问",
  implicit: "隐含追问",
  multi: "多对象",
  common: "同名常识",
  hard: "同名扩展",
  neutral: "无关话题",
};
const reports = [];
for (const name of ["baseline", "fallback", "acceptance"]) {
  const report = JSON.parse(await readFile(join(process.argv[2], name + ".json"), "utf8"));
  assert.equal(report.fingerprint, fingerprint);
  assert.equal(report.vectors, name !== "fallback");
  assert.equal(report.direct, 40);
  assert.equal(report.isolated, 20);
  const { scored, summary } = evaluate(report.rows);
  assert.deepEqual(summary, report.summary);
  reports.push(scored);
  console.error(name, summary);
  for (const key of Object.keys(groups)) {
    const part = scored.filter((r) => r.group === key);
    console.error(groups[key], part.filter((r) => r.exact).length + "/" + part.length);
  }
}
const show = (r) => (r.available ? r.hits.join("、") || "无" : "读取不可用");
const table = [
  [
    "序号",
    "题号",
    "分组",
    "问句",
    "预期主题",
    "P4.5",
    "P5 无向量",
    "P5 含向量",
    "P5 漏选",
    "P5 多选",
    "回复语言保留",
    "耗时 ms",
  ],
];
for (const [i, p] of probes.entries()) {
  const results = reports.map((rows) => rows[i]);
  const r = results[2];
  table.push([
    i + 1,
    p.id,
    groups[p.group],
    p.query,
    p.expected.join("、") || "无",
    ...results.map(show),
    r.missed.join("、"),
    r.extra.join("、"),
    r.style ? "是" : "否",
    r.ms,
  ]);
}
const quote = (v) => '"' + String(v).replaceAll('"', '""') + '"';
process.stdout.write("\uFEFF" + table.map((row) => row.map(quote).join(",")).join("\r\n") + "\r\n");
