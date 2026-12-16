"use client";
import { useState } from "react";
import { agentTasks, agentComparable, agentIssues, agentWarnings } from "../../../src/admin/agent-suite.js";
import { retestUrl } from "../../../src/admin/evaluation-quality.js";

const labels = { passed: "通过", failed: "未通过", pending: "未运行" };
const num = (n) => n.toLocaleString("zh-CN");
function Summary({ report }) {
  if (!report) return <p>选择历史批次，或固定当前报告后跨页对照。</p>;
  const rows = report.cases.filter((c) => c.status !== "pending");
  return (
    <>
      <strong>
        通过 {report.passed} / {rows.length}
      </strong>
      　{rows.filter((c) => c.warnings.length).length} 题有警告
      <br />
      {report.totals.requests} 次请求 · {num(report.totals.input + report.totals.output)} Token ·{" "}
      {(rows.reduce((n, c) => n + c.ms, 0) / 1000).toFixed(2)} 秒
      <small>
        {report.model} · {report.sandbox} · {report.revision.slice(0, 8)}
      </small>
    </>
  );
}
function option(r) {
  return (
    <option key={r.id} value={r.id}>
      {r.version} · {r.mode === "mock" ? "模拟" : "本地实测"} #{r.batch} · {r.revision.slice(0, 8)}
    </option>
  );
}
function Change({ row, before }) {
  if (!before || before.status === "pending" || row.status === "pending") return "—";
  const delta = row.tokens - before.tokens;
  const ms = row.ms - before.ms;
  return (
    <>
      {row.status === before.status ? "结果持平" : row.status === "passed" ? "改善" : "退步"}
      <small>
        {ms > 0 ? "+" : ""}
        {num(ms)} ms · {delta > 0 ? "+" : ""}
        {num(delta)} Token
      </small>
    </>
  );
}
export function AgentReports({ reports, resultId, pinned, pinUrl }) {
  const [targetId, setTarget] = useState(
    (reports.find((r) => r.id === resultId) ?? reports.find((r) => r.id !== pinned?.id) ?? reports[0]).id,
  );
  const [baseId, setBase] = useState(pinned?.id ?? "");
  const [selected, setSelected] = useState([]);
  const target = reports.find((r) => r.id === targetId);
  const choices = [...reports, ...(pinned && !reports.some((r) => r.id === pinned.id) ? [pinned] : [])].filter(
    (r) => r.id !== targetId,
  );
  const base = choices.find((r) => r.id === baseId);
  const comparable = agentComparable(base, target);
  const pin = new URLSearchParams(pinUrl.split("?")[1]);
  pin.set("base", target.id);
  pin.set("result", target.id);
  const url = retestUrl(target, selected);
  return (
    <section className="admin-panel admin-detail eval-report">
      <h2>通用 Agent · 交付验收</h2>
      <div className="memory-comparison">
        <div>
          <label>
            当前批次
            <select
              value={targetId}
              onChange={(e) => {
                setTarget(e.target.value);
                setSelected([]);
                if (e.target.value === baseId) setBase("");
              }}
            >
              {reports.map(option)}
            </select>
          </label>
          <Summary report={target} />
        </div>
        <div>
          <label>
            基线批次
            <select value={base?.id ?? ""} onChange={(e) => setBase(e.target.value)}>
              <option value="">仅看当前批次</option>
              {choices.map(option)}
            </select>
          </label>
          <Summary report={base} />
        </div>
      </div>
      {target.mode === "local" && <a href={"/admin/evaluations?" + pin}>固定当前批次为跨页基线</a>}
      {base && !comparable && (
        <p className="eval-warning">模拟结果或模型、题包、评分规则、沙箱不一致，仅展示原始结果。</p>
      )}
      <p>只对照双方都执行的题目。警告单独列出，不改变下载验收结果。</p>
      <div className="memory-results">
        <table className="admin-table">
          <thead>
            <tr>
              {["复测", "任务", "当前", "基线", "耗时", "请求 / Token", "较基线", "验收记录"].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {target.cases.map((row) => {
              const before = base?.cases.find((c) => c.id === row.id),
                done = row.status !== "pending";
              return (
                <tr key={row.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={"复测 " + row.id}
                      disabled={!done || target.mode === "mock"}
                      checked={selected.includes(row.id)}
                      onChange={(e) =>
                        setSelected(e.target.checked ? [...selected, row.id] : selected.filter((x) => x !== row.id))
                      }
                    />
                  </td>
                  <th scope="row">
                    {row.id}
                    <small>{agentTasks[row.id].title}</small>
                  </th>
                  <td className={done ? (row.status === "passed" ? "eval-improved" : "eval-regressed") : ""}>
                    {labels[row.status]}
                  </td>
                  <td>{labels[before?.status] ?? "—"}</td>
                  <td>{done ? (row.ms / 1000).toFixed(2) + " s" : "—"}</td>
                  <td>{done ? row.calls + " / " + num(row.tokens) : "—"}</td>
                  <td>
                    <Change row={row} before={comparable ? before : null} />
                  </td>
                  <td>
                    {done && (
                      <>
                        {row.issues.map((x) => (
                          <div key={x} className="eval-regressed">
                            {agentIssues[x]}
                          </div>
                        ))}
                        {row.warnings.map((x) => (
                          <div key={x} className="eval-warning">
                            {agentWarnings[x]}
                          </div>
                        ))}
                        <details>
                          <summary>{row.downloads[0]?.name ?? "执行详情"}</summary>
                          <small>
                            {row.turns} 轮 · 输入 {num(row.input)} · 输出 {num(row.output)}
                          </small>
                          <small>工具 {row.tools.join(" → ") || "—"}</small>
                          {row.downloads.map((a, i) => (
                            <small key={i}>
                              {a.name ?? "非预期文件"} · SHA-256 {a.hash}
                            </small>
                          ))}
                        </details>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="eval-actions">
        {url ? (
          <a href={url}>填入复测题号并固定基线（{selected.length}）</a>
        ) : (
          <span>
            {target.mode === "mock" ? "模拟回执不发起真实复测。" : "勾选已执行的题目，可将题号带到任务表单。"}
          </span>
        )}
      </div>
    </section>
  );
}
