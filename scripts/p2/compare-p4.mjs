// Compare actual effects of exactly the same frozen cases. The model's
// decision alone is not counted as a database write.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { holdout, holdoutFingerprint } from "./p4.mjs";
import { contrast, contrastFingerprint } from "./p4-contrast.mjs";
import { summarize } from "./results.mjs";

const root = process.argv[2];
const targets = holdout.filter((s) => s.group === "REINFORCE");
const reports = [];
for (const name of ["baseline", "rules", "acceptance"]) {
  const report = JSON.parse(await readFile(join(root, name + ".json"), "utf8"));
  assert.equal(report.holdoutFingerprint, holdoutFingerprint);
  assert.equal(report.contrastFingerprint, contrastFingerprint);
  for (const [arm, key] of Object.entries({ holdout, wrong: targets, retrieved: targets, contrast })) {
    const { rows, summary } = report.groups[arm];
    assert.deepEqual(
      rows.map((r) => r.id),
      key.map((s) => s.id)
    );
    assert.deepEqual(summary, summarize(rows));
    assert.ok(rows.every((r, i) => !r.correct || (r.writes === 1 && r.removed && key[i].group !== "IGNORE")));
    if (arm === "wrong") assert.ok(rows.every((r, i) => r.sent && r.selected === key[i].near));
    if (arm === "retrieved") assert.ok(rows.every((r, i) => r.matched === (r.selected === key[i].target)));
    if (arm === "contrast") {
      assert.ok(
        rows.every((r, i) => r.variant === key[i].variant && (r.sent || (!r.expectWrite && !r.writes)))
      );
      if (reports.length)
        assert.deepEqual(
          rows.map((r) => r.sent),
          reports[0].groups.contrast.rows.map((r) => r.sent)
        );
    }
    if (name !== "acceptance") assert.ok(rows.every((r) => !r.nliChecked));
  }
  for (const [i, g] of report.holdoutLoad.entries()) {
    assert.deepEqual(
      g.rows.map((r) => r.id),
      targets.map((s) => s.id)
    );
    assert.equal(g.controls.length, 50);
    if (reports.length)
      assert.deepEqual(
        g.controls.map((c) => c.prompt),
        reports[0].holdoutLoad[i].controls.map((c) => c.prompt)
      );
    assert.equal(g.unrelatedHits, g.controls.filter((c) => c.hits.length).length);
  }
  reports.push(report);
}
const table = [
  [
    "题组",
    "题号",
    "范围",
    "用户表达",
    "旧目标",
    "预期",
    "P3.5",
    "P4 规则",
    "P4 含双向判定",
    "本地判定",
    "新会话注入",
    "撤回核验",
  ],
];
const variant = {
  value: "变更内容",
  scope: "新增条件",
  subject: "变更对象",
  strength: "弱化要求",
  equivalent: "等义",
};
const result = (r) =>
  r.writes ? (r.correct ? "正确写入" : "误写") : r.expectWrite ? "漏写" : r.sent ? "正确拦截" : "预筛跳过";
for (const [arm, key] of Object.entries({ holdout, contrast })) {
  for (const [i, s] of key.entries()) {
    const rows = reports.map((r) => r.groups[arm].rows[i]);
    const current = rows[2];
    table.push([
      variant[s.variant] ?? "主验收",
      i + 1,
      s.project ? "项目" : "个人",
      s.prompts.join(" ｜ "),
      s.notes[s.target]?.content ?? "",
      current.expectWrite ? "写入" : "跳过",
      ...rows.map(result),
      current.nliChecked ? (current.nliSupported ? "通过" : "拒绝") : "未调用",
      !current.correct ? "" : current.injected ? "是" : "否",
      current.removed ? "通过" : "",
    ]);
  }
}
const quote = (v) => '"' + String(v).replaceAll('"', '""') + '"';
process.stdout.write("\uFEFF" + table.map((r) => r.map(quote).join(",")).join("\r\n") + "\r\n");
