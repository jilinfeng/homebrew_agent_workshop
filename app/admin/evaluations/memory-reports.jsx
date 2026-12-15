"use client";

import { useState } from "react";
import { arms, compareCases, summarize } from "../../../src/admin/memory-report.js";

const names = { basic: "基础", semantic: "语义" };
const changes = { same: "持平", unpaired: "不可比", improved: "转为通过", regressed: "退步", changed: "失分项变化" };
const steps = ["当轮", "写入", "读取", "复用", "边界"];
function title(report) {
  return [report.version, report.revision, report.mode === "local" ? "本地" : "生产", report.model,
    "批次 " + report.batch, "导入 " + new Date(report.recordedAt).toISOString().slice(0, 16).replace("T"," ") + " UTC"].join(" · ");
}
function result(row) {
  if (!row || row.status === "pending") return "未执行";
  if (row.status === "precondition") return "前置失败";
  if (row.status === "passed") return "通过";
  const failed = steps.filter((_,i) => !row.points[i]);
  if (row.prohibited) failed.push("禁项");
  return row.score + " 分 · " + failed.join("、");
}
function Summary({ report }) {
  const total = summarize(report);
  return <div>
    {arms.map(arm => {
      const stats = summarize(report, arm);
      return <p key={arm}>{names[arm]}组通过 {stats.passed}/{stats.executed} · 前置失败 {stats.precondition} · 禁项 {stats.prohibited}</p>;
    })}
    <p>已执行 {total.executed}/24 · 模型请求 {total.calls}（整理 {total.organizer}）· {total.tokens.toLocaleString("zh-CN")} Token</p>
  </div>;
}
export function MemoryReports({ reports }) {
  const [targetId, setTarget] = useState(reports[0].id);
  const [baseId, setBase] = useState(reports[1]?.id);
  const [filter, setFilter] = useState("all");
  const target = reports.find(r => r.id === targetId) ?? reports[0];
  const base = reports.find(r => r.id === baseId && r !== target) ?? reports.find(r => r !== target);
  const rows = compareCases(base, target);
  const regression = rows.filter(r => r.change === "regressed").length;
  return <section className="admin-panel admin-detail">
    <h2>记忆评测对照 · 12 题</h2>
    <div className="memory-comparison">
      {[[base, "基线", setBase], [target, "当前", setTarget]].map(([report, name, select]) =>
        report && <div key={name}>
          <label>{name}批次
            <select value={report.id} onChange={e => select(e.target.value)}>
              {reports.filter(r => name === "当前" || r !== target).map(r =>
                <option key={r.id} value={r.id}>{title(r)}</option>)}
            </select>
          </label>
          <Summary report={report} />
        </div>)}
    </div>
    <p>通过率按已执行题计算，前置失败计入分母。未执行不参与对照。不同环境或模型的差异仅供排查。</p>
    <div className="trial-controls">
      <label>筛选结果
        <select value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">全部</option>
          <option value="failed">当前未通过或未执行</option>
          {base && <option value="regressed">退步（{regression}）</option>}
          {base && <option value="changed">全部差异及不可比项</option>}
        </select>
      </label>
    </div>
    <div className="memory-results">
      <table className="admin-table">
        <thead><tr><th>题号</th><th>组别</th>{base && <th>基线</th>}<th>当前</th>{base && <th>变化</th>}<th>当前请求 / Token</th></tr></thead>
        <tbody>{rows.filter(({ row, change }) => filter === "all" || (filter === "failed" ? row.status !== "passed"
          : filter === "changed" ? change !== "same" : change === filter)).map(({ row, before, change }) =>
          <tr key={row.arm + row.id}>
            <td>{row.id}</td><td>{names[row.arm]}</td>{base && <td>{result(before)}</td>}<td>{result(row)}</td>
            {base && <td className={change === "regressed" ? "trial-blocked" : undefined}>{changes[change]}</td>}
            <td>{row.status === "pending" ? "—" : row.calls + " / " + row.tokens.toLocaleString("zh-CN")}</td>
          </tr>)}</tbody>
      </table>
    </div>
  </section>;
}
