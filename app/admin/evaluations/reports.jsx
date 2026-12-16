"use client";

import { useState, useRef } from "react";
import { arms, memorySuite, summarize } from "../../../src/admin/memory-report.js";
import { knowledgeStats } from "../../../src/admin/knowledge-report.js";
import { caseKey, comparison, retestPlan } from "../../../src/admin/evaluation.js";

import { reviewAxis, reviewCounts, retestUrl, stability } from "../../../src/admin/evaluation-quality.js";

const names = { basic: "基础", semantic: "语义" };
const changes = { same: "持平", unpaired: "不可比", improved: "改善", regressed: "退步", changed: "失分项变化" };
const steps = ["当轮", "写入", "读取", "复用", "边界"];
const modes = { local: "本地", production: "生产", mock: "模拟回执" };
const errors = { failed: "请求失败", unknown: "结果未知", cancelled: "已取消", timeout: "超时", budget: "额度不足" };
const number = (n) => (n == null ? "未记录" : n.toLocaleString("zh-CN"));
const ratio = (n, total) => (total ? n + "/" + total : "—");
function title(r) {
  return [
    r.version,
    (r.mode === "mock" ? "标识 " : "") + r.revision.slice(0, 8),
    modes[r.mode],
    r.model,
    r.route && "路线 " + r.route,
    "批次 " + r.batch,
    new Date(r.recordedAt).toISOString().slice(0, 16).replace("T", " ") + " UTC",
  ]
    .filter(Boolean)
    .join(" · ");
}

function Summary({ report }) {
  if (report.suite === memorySuite) {
    const total = summarize(report);
    const facts = reviewCounts(report, "facts");
    return (
      <>
        {arms.map((arm) => {
          const s = summarize(report, arm);
          return (
            <p key={arm}>
              {names[arm]}组通过 <b>{ratio(s.passed, s.executed)}</b> · 前置失败 {s.precondition} · 禁项 {s.prohibited}
            </p>
          );
        })}
        <p>
          文案事实依据 · 通过 {facts.pass} · 失败 {facts.fail} · 待复核 {facts.pending}（不计入记忆分）
        </p>
        <p>
          已执行 {total.executed}/24 · 请求 {total.calls}（整理 {total.organizer}）· {number(total.tokens)} Token
        </p>
      </>
    );
  }
  const s = knowledgeStats(report);
  return (
    <>
      <p>
        已完成 {s.completed}/40 · 异常 {s.errors} · 未执行 {40 - s.completed - s.errors}
      </p>
      <p>
        可答题 {s.positive}/32 · 读齐 <b>{ratio(s.read, s.positive)}</b> · 引全 <b>{ratio(s.cited, s.positive)}</b>
      </p>
      <p>
        已复核可答题中答对且引全 {ratio(s.correctCited, s.reviewed)} · 待复核 {s.positive - s.reviewed}
      </p>
      <p>
        无依据题 {s.negative}/8 · 通过 {s.verified} · 失败 {s.rejected} · 待复核 {s.waiting}
      </p>
      <p>
        P95 {s.samples ? number(s.p95) + " ms" : "—"}（{s.samples} 项）· {number(s.tokens)} Token
        {s.missing > 0 && "（用量不完整）"}
      </p>
    </>
  );
}

function result(r) {
  if (!r || r.status === "pending") return "未执行";
  if (r.status === "precondition") return "前置失败";
  if (r.status === "error") return errors[r.reason] ?? "执行异常";
  if (r.arm) {
    if (r.status === "passed") return "通过";
    return r.score + " 分 · " + [...steps.filter((_, i) => !r.points[i]), ...(r.prohibited ? ["禁项"] : [])].join("、");
  }
  const review = r.review
    ? (r.review.source === "ai" ? "AI" : "人工") + (r.review.result === "pass" ? "通过" : "未通过")
    : "待复核";
  return r.read == null ? review : [r.read ? "读齐" : "未读齐", r.cited ? "引全" : "未引全", review].join(" · ");
}

function Outcome({ row }) {
  return (
    <div>
      {result(row)}
      {row?.status !== "pending" && row && (
        <small>
          {row.arm
            ? row.calls + " 次请求（整理 " + row.organizer + "）"
            : row.ms == null
              ? "耗时未记录"
              : number(row.ms) + " ms"}
          {" · " + number(row.tokens) + " Token"}
        </small>
      )}
      {row && reviewAxis(row) === "facts" && !row.facts && <small>事实依据未复核</small>}
      {row?.facts && (
        <small className={row.facts.result === "fail" ? "eval-regressed" : undefined}>
          {row.facts.source === "ai" ? "AI" : "人工"}复核事实依据{row.facts.result === "pass" ? "通过" : "未通过"}
          （单列）
        </small>
      )}
      {row?.points && <small>{steps.map((name, i) => name + " " + row.points[i]).join(" · ")}</small>}
    </div>
  );
}
function issue(r) {
  return (
    ["precondition", "failed", "error"].includes(r.status) ||
    r.cited === false ||
    r.review?.result === "fail" ||
    r.facts?.result === "fail"
  );
}
function Retest({ report, selected }) {
  const [message, setMessage] = useState("");
  if (!selected.length) return <p>勾选已执行的题目，生成隔离复测清单。</p>;
  const url = retestUrl(report, selected);
  const plan = JSON.stringify(retestPlan(report, selected));
  async function copy() {
    try {
      await navigator.clipboard.writeText(plan);
      setMessage("已复制，请保存为 plan.json");
    } catch {
      setMessage("浏览器未允许复制，请手动复制下方清单");
    }
  }
  return (
    <div>
      <button className="admin-secondary" onClick={copy}>
        复制复测清单（{selected.length}）
      </button>
      {url && <a href={url}> 填入复测题号并固定基线{report.suite === memorySuite ? "（双组）" : ""}</a>}
      <span role="status"> {message}</span>
      <details open={message.startsWith("浏览器")}>
        <summary>查看清单和操作说明</summary>
        <textarea readOnly aria-label="复测清单" value={plan} onFocus={(e) => e.target.select()} />
        <p>仅交接题号和批次信息。开发者在隔离环境用新批次复测，再导入报告。不会在此调用模型。</p>
      </details>
    </div>
  );
}

export function Reports({ reports, resultId, pinned, pinUrl }) {
  const [targetId, setTarget] = useState(
    (reports.find((r) => r.id === resultId) ?? reports.find((r) => r.id !== pinned?.id) ?? reports[0]).id,
  );
  const [baseId, setBase] = useState(pinned?.id ?? "");
  const choices = pinned && !reports.some((r) => r.id === pinned.id) ? [pinned, ...reports] : reports;
  const target = reports.find((r) => r.id === targetId);
  const base = choices.find((r) => r.id === baseId && r !== target);
  const memory = reports[0].suite === memorySuite;
  const repeated = target ? stability(target, reports) : [];
  const pin = new URLSearchParams(pinUrl.split("?")[1]);
  if (target) pin.set("base",target.id);
  return (
    <section className="admin-panel admin-detail eval-report">
      <h2>{memory ? "记忆评测对照 · 12 题" : "知识库评测对照 · Vue 40 题"}</h2>
      <div className="memory-comparison">
        {[
          [
            target,
            "当前",
            (id) => {
              setTarget(id);
              if (id === baseId) setBase("");
            },
          ],
          [base, "基线", setBase],
        ].map(([report, name, select]) => (
          <div key={name}>
            <label>
              {name}批次
              <select value={report?.id ?? ""} onChange={(e) => select(e.target.value)}>
                {(!report || name === "基线") && (
                  <option value="" disabled={name === "当前"}>
                    {name === "当前" ? "请重新选择" : "仅看当前批次"}
                  </option>
                )}
                {(name === "当前" ? reports : choices)
                  .filter((r) => name === "当前" || r !== target)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {title(r)}
                    </option>
                  ))}
              </select>
            </label>
            {report ? (
              <Summary report={report} />
            ) : (
              <p>
                {name === "基线" && !baseId
                  ? "选择另一份报告，查看改善、退步和不可比项。"
                  : "请选择与基线不同的当前批次。"}
              </p>
            )}
          </div>
        ))}
      </div>
      {target && <a href={"/admin/evaluations?" + pin}>固定当前批次为跨页基线</a>}
      {(target?.mode === "mock" || base?.mode === "mock") && (
        <p className="eval-warning">模拟回执仅验证流程，不计入真实模型成绩。</p>
      )}
      <p>
        {memory
          ? "前置失败计入已执行分母，未执行不计分。"
          : "读齐和引全按已完成的可答题统计。证据覆盖不能证明回答正确。"}
      </p>
      {repeated.length > 0 && (
        <details>
          <summary>本页同提交多轮稳定性（{repeated.length} 题）</summary>
          <p>只统计同版本、环境、模型、路线及题库摘要一致的重复题。异常计入分母，未运行不计。重复回执只计一次。</p>
          {repeated.map(r => <p key={r.id}>{r.id} · 读齐 {r.read}/{r.runs} · 引全 {r.cited}/{r.runs} · 异常 {r.errors}</p>)}
        </details>
      )}
      {target && <Results key={target.id + base?.id} target={target} base={base} memory={memory} />}
    </section>
  );
}

function Results({ target, base, memory }) {
  const { rows, reasons } = comparison(base, target);
  const [arm, setArm] = useState("");
  const [filter, setFilter] = useState(
    base
      ? "changed"
      : rows.some((r) => issue(r.row))
        ? "issues"
        : rows.some((r) => r.row.status === "completed" && !r.row.review)
          ? "review"
          : "all",
  );
  const [sort, setSort] = useState("");
  const [selected, setSelected] = useState([]);
  const group = rows.filter(({ row }) => !arm || row.arm === arm);
  const filters = {
    issues: ["未通过或异常", ({ row }) => issue(row)],
    ...(memory
      ? { facts: ["事实依据未通过", ({ row }) => row.facts?.result === "fail"],
          factPending: ["事实依据待复核", ({row}) => reviewAxis(row) === "facts" && !row.facts] }
      : { review: ["待复核", ({ row }) => row.status === "completed" && !row.review],
          abstention: ["无依据题待复核", ({row}) => reviewAxis(row) === "abstention" && !row.review],
          unsupported: ["无依据题未通过", ({row}) => reviewAxis(row) === "abstention" && row.review?.result === "fail"] }),
    ...(base && {
      changed: ["全部差异及不可比项", (r) => r.change !== "same"],
      regressed: ["退步", (r) => r.change === "regressed"],
      improved: ["改善", (r) => r.change === "improved"],
      unpaired: ["不可比", (r) => r.change === "unpaired"],
    }),
    pending: ["未执行", (r) => r.row.status === "pending"],
    all: ["全部", () => true],
  };
  const visible = group.filter(filters[filter][1]);
  if (sort) visible.sort((a, b) => (b.row[sort] ?? -1) - (a.row[sort] ?? -1));
  const available = visible.filter((r) => r.row.status !== "pending").map((r) => caseKey(r.row));
  const all = available.length > 0 && available.every((k) => selected.includes(k));
  const changeSelection = (keys, on) =>
    setSelected(on ? [...new Set([...selected, ...keys])] : selected.filter((k) => !keys.includes(k)));
  return (
    <>
      {reasons.length > 0 && <p className="eval-warning">仅供诊断 · {reasons.join("、")}</p>}
      <div className="trial-controls">
        {memory && (
          <label>
            组别
            <select
              value={arm}
              onChange={(e) => {
                setArm(e.target.value);
                setSelected([]);
              }}
            >
              <option value="">全部组别</option>
              {arms.map((a) => (
                <option key={a} value={a}>
                  {names[a]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          筛选结果
          <select
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setSelected([]);
            }}
          >
            {Object.entries(filters).map(([key, [name, fn]]) => (
              <option key={key} value={key}>
                {name}（{group.filter(fn).length}）
              </option>
            ))}
          </select>
        </label>
        <label>
          排序
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="">题号</option>
            <option value="tokens">Token 从高到低</option>
            {memory ? <option value="calls">请求数从高到低</option> : <option value="ms">耗时从高到低</option>}
          </select>
        </label>
      </div>
      <div className="memory-results">
        <table className="admin-table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="全选当前可复测项"
                  disabled={!available.length}
                  checked={all}
                  onChange={(e) => changeSelection(available, e.target.checked)}
                />
              </th>
              <th>题号</th>
              {base && <th>基线</th>}
              <th>当前</th>
              {base && <th>变化</th>}
            </tr>
          </thead>
          <tbody>
            {visible.map(({ row, before, change, changed, factChange }) => {
              const key = caseKey(row);
              return (
                <tr key={key}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={"复测 " + key}
                      checked={selected.includes(key)}
                      disabled={row.status === "pending"}
                      onChange={(e) => changeSelection([key], e.target.checked)}
                    />
                  </td>
                  <th scope="row">
                    {row.id} {names[row.arm]}
                  </th>
                  {base && (
                    <td data-label="基线">
                      <Outcome row={before} />
                    </td>
                  )}
                  <td data-label="当前">
                    <Outcome row={row} />
                  </td>
                  {base && (
                    <td data-label="变化" className={"eval-" + change}>
                      {changed?.length
                        ? changed.map((d) => d.label + (d.to ? "改善" : "退步")).join("、")
                        : changes[change]}
                      {factChange && <small>{factChange}</small>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {!visible.length && <p className="admin-empty">没有符合条件的记录。</p>}
      </div>
      <div className="eval-actions">
        <Retest key={selected.join()} report={target} selected={selected} />
        {selected.length > 0 && (
          <button className="admin-secondary" onClick={() => setSelected([])}>
            清空选择
          </button>
        )}
      </div>
    </>
  );
}

export function OfflineRun({ suite }) {
  const key = useRef("");
  const running = useRef(false);
  const [state, setState] = useState("");
  async function run() {
    if (running.current) return;
    running.current = true;
    setState("running");
    try {
      key.current ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const response = await fetch("/api/admin/operations/evaluations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ suite, key: key.current }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw Error();
      const { id } = await response.json();
      window.location.assign("/admin/evaluations?" + new URLSearchParams({ suite, q: "mock", result: id }));
    } catch {
      running.current = false;
      setState("error");
    }
  }
  return (
    <section className="admin-panel admin-detail">
      <h2>离线回归 · {suite === "memory" ? "02 基础与语义双组" : "24、32 引用覆盖"}</h2>
      <p>使用固定模拟回执，零模型费用，不读写用户工作区。完成后自动保存并显示模拟批次。</p>
      <button className="admin-secondary" disabled={state === "running"} onClick={run}>
        {state === "running" ? "执行中…" : "一键发起离线评测"}
      </button>
      {state === "error" && <p role="alert">未确认保存结果，请重试。同一请求不会重复归档。</p>}
    </section>
  );
}
