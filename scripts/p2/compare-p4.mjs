// Compare actual effects of exactly the same frozen cases. The model's
// decision alone is not counted as a database write.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const p45 = process.argv.includes("--p45");
const { holdout, holdoutFingerprint } = p45 ? await import("./p45.mjs") : await import("./p4.mjs");
const { contrast, contrastFingerprint } = p45
  ? await import("./p45-contrast.mjs")
  : await import("./p4-contrast.mjs");
import { summarize } from "./results.mjs";

const { events, eventFingerprint } = p45 ? await import("./p45-events.mjs") : {};
const root = process.argv[2];
const targets = holdout.filter((s) => s.group === "REINFORCE");
const reports = [];
for (const name of ["baseline", "rules", "acceptance"]) {
  const report = JSON.parse(await readFile(join(root, name + ".json"), "utf8"));
  assert.equal(report.holdoutFingerprint, holdoutFingerprint);
  assert.equal(report.contrastFingerprint, contrastFingerprint);
  if (p45) assert.equal(report.eventFingerprint, eventFingerprint);
  for (const [arm, key] of Object.entries({
    holdout,
    wrong: targets,
    retrieved: targets,
    contrast,
    ...(p45 && { selected: holdout, events }),
  })) {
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
        rows.every(
          (r, i) =>
            r.variant === key[i].variant &&
            (r.sent || (!r.writes && (!r.expectWrite || (p45 && r.number === 66))))
        )
      );
      if (reports.length)
        assert.deepEqual(
          rows.map((r) => r.sent),
          reports[0].groups.contrast.rows.map((r) => r.sent)
        );
    }
    if (arm === "events") assert.ok(rows.every((r, i) => r.sent && r.variant === key[i].variant));
    if (arm === "selected") {
      assert.deepEqual(
        rows.filter((r) => r.group === "REINFORCE"),
        report.groups.retrieved.rows
      );
      for (const [i, r] of rows.entries()) {
        if (["UPDATE", "REINFORCE"].includes(key[i].group)) {
          assert.ok(Number.isInteger(r.selected) && r.selected >= -1 && r.selected < key[i].notes.length);
          assert.equal(r.matched, r.selected === key[i].target);
          if (r.correct) assert.ok(r.matched);
        } else assert.equal(r.matched, null);
      }
    }
    if (name === "rules" || (!p45 && name === "baseline")) assert.ok(rows.every((r) => !r.nliChecked));
    else if (arm === "contrast") assert.ok(rows.some((r) => r.nliChecked));
  }
  for (const [i, g] of report.holdoutLoad.entries()) {
    assert.deepEqual(
      g.rows.map((r) => r.id),
      targets.map((s) => s.id)
    );
    assert.equal(g.controls.length, p45 ? 60 : 50);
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
    ...(p45 ? ["P4 含双向判定", "P4.5 规则", "P4.5 含双向判定"] : ["P3.5", "P4 规则", "P4 含双向判定"]),
    "本地判定",
    "新会话注入",
    "撤回核验",
  ],
];
const variant = {
  event: "变更事件",
  value: "变更内容",
  scope: "新增条件",
  subject: "变更对象",
  strength: "弱化要求",
  equivalent: "等义",
};
const result = (r) =>
  r.writes ? (r.correct ? "正确写入" : "误写") : r.expectWrite ? "漏写" : r.sent ? "正确拦截" : "预筛跳过";
for (const [arm, key] of Object.entries(
  p45 ? { selected: holdout, contrast, events } : { holdout, contrast }
)) {
  for (const [i, s] of key.entries()) {
    const rows = reports.map((r) => r.groups[arm].rows[i]);
    const current = rows[2];
    table.push([
      arm === "events" && s.variant === "equivalent"
        ? "事件等义"
        : (variant[s.variant] ?? (p45 ? "本地选取" : "主验收")),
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
