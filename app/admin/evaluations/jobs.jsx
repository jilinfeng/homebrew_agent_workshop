"use client";

import { useEffect, useState, useRef } from "react";
import { agentIds, agentTasks } from "../../../src/admin/agent-suite.js";
import catalog from "../../../src/admin/evaluation-catalog.json";

const endpoint = "/api/admin/operations/evaluation-jobs";
const statuses = {
  queued: "排队中",
  running: "执行中",
  stopping: "停止中",
  stopped: "已停止",
  review: "待复核或归档",
  completed: "已完成",
  blocked: "已阻止",
  unknown: "回执待核对",
};
const reasons = {
  preflight: "检查题包、凭据、版本和执行环境",
  execution: "执行异常，请核对隔离日志",
  archive: "归档校验失败",
  budget: "剩余额度不足",
  operator: "管理员停止",
  estimate: "实际用量超出预留",
  receipt: "缺少用量回执",
  heartbeat: "执行器心跳中断",
};
const labels = {
  requests: "请求次数",
  input: "输入 Token",
  output: "输出 Token",
};
async function call(path = "", body) {
  const r = await fetch(endpoint + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok)
    throw Error(
      r.status === 409
        ? "请求键或基线冲突，请核对任务列表。"
        : r.status === 400
          ? "请核对题号和额度。"
          : "未确认结果，请刷新任务列表后重试。",
    );
  return r.json();
}
const number = (n) => n.toLocaleString("zh-CN");
function Job({ job, suite, onStop }) {
  const { plan, usage, status, finished } = job;
  const q = new URLSearchParams({
    suite,
    q: job.reportId,
    result: job.reportId,
  });
  if (plan.baseline) q.set("base", plan.baseline);
  return (
    <li>
      <div className="job-line">
        <strong>
          {statuses[status]} · {plan.mode === "live" ? "真实模型" : "模拟计量"} · {plan.model}
        </strong>
        <span>{new Date(job.createdAt).toISOString().slice(0, 16).replace("T", " ")} UTC</span>
      </div>
      <div className="job-line">
        <progress aria-label="已执行" value={finished.length} max={plan.items.length} />
        <span>
          已执行 {finished.length}/{plan.items.length} {suite === "memory" ? "组" : "题"}
        </span>
      </div>
      <p>
        {Object.entries(labels)
          .map(([key, label]) => label + " " + number(usage[key]) + " / " + number(plan.budget[key]))
          .join("　")}
      </p>
      {usage.pending > 0 && (
        <p>
          在途 {usage.pending} 次，预留输入 {number(usage.heldInput)}、输出 {number(usage.heldOutput)}{" "}
          Token，已计入请求数。
        </p>
      )}
      {job.reason && <p>{reasons[job.reason] ?? job.reason}</p>}
      {status === "queued" && <p>等待隔离执行器领取。关闭页面不取消任务。</p>}
      {status === "review" && (
        <p>
          {suite === "memory"
            ? "已执行，等待隔离环境复核开放式回答。"
            : suite === "agent"
              ? "核对模型用量并归档下载验收结果。"
              : "等待核对用量并归档引用覆盖结果。"}
        </p>
      )}
      <details>
        <summary>任务详情</summary>
        <p>
          {job.id} · {plan.version}
        </p>
        <p>执行范围　{plan.items.join("、")}</p>
        <p>已完成　{finished.join("、") || "暂无"}</p>
      </details>
      {["queued", "running", "review"].includes(status) && (
        <button type="button" className="admin-secondary" onClick={() => onStop(job.id)}>
          停止任务
        </button>
      )}
      {job.reportId && <a href={"/admin/evaluations?" + q}>{plan.baseline ? "查看基线对照" : "查看归档报告"}</a>}
    </li>
  );
}
export function EvaluationJobs({ suite, initial, baseline, version, prefill }) {
  const [jobs, setJobs] = useState(initial),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState({ numbers: prefill });
  const [spec, setSpec] = useState(null),
    lock = useRef(false),
    refreshId = useRef(0);
  const memory = suite === "memory",
    agent = suite === "agent",
    config = catalog[suite];
  const list = jobs.filter((j) => j.plan.suite === config.suite);
  async function refresh() {
    const id = ++refreshId.current;
    try {
      const rows = await call();
      if (refreshId.current === id) {
        setJobs(rows);
        setError("");
      }
    } catch (e) {
      if (refreshId.current === id) setError(e.message);
    }
  }
  useEffect(() => {
    const id = setInterval(
      () => {
        if (!document.hidden) refresh();
      },
      jobs.some((j) => ["running", "stopping", "queued", "review"].includes(j.status)) ? 4000 : 30000,
    );
    return () => {
      clearInterval(id);
      refreshId.current++;
    };
  }, [jobs]);
  function prepare(e) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setDraft(Object.fromEntries(data));
    const values = data.get("numbers").trim();
    const questions = values
      ? values.split(/[，,、\s]+/).map((n) => (agent ? n.toUpperCase() : n.padStart(2, "0")))
      : undefined;
    if (
      questions &&
      (questions.some((n) =>
        agent ? !agentIds.includes(n) : !/^\d{2}$/.test(n) || +n < 1 || +n > (memory ? 12 : 40),
      ) ||
        new Set(questions).size !== questions.length)
    ) {
      setError("请输入范围内的不重复题号。");
      return;
    }
    const budget = Object.fromEntries(Object.keys(labels).map((k) => [k, Number(data.get(k))]));
    setSpec({
      mode: "live",
      confirmed: true,
      key: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""),
      suite,
      questions,
      budget,
      baseline: baseline?.id ?? null,
    });
    setError("");
  }
  async function send(id) {
    if (lock.current || (!id && !spec)) return;
    if (id && !window.confirm("停止后不再发起新请求，已发出的请求仍需结算。确认停止？")) return;
    lock.current = true;
    setBusy(true);
    try {
      const job = await call(id ? "/" + id + "/stop" : "", id ? {} : spec);
      refreshId.current++;
      setJobs((rows) => [job, ...rows.filter((j) => j.id !== job.id)].slice(0, 30));
      if (!id) {
        setDraft({});
        setSpec(null);
      }
      setError("");
    } catch (e) {
      setError(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <section id="live-job" className="admin-panel admin-detail evaluation-jobs">
      <div className="job-line">
        <h2>真实模型评测</h2>
        <button className="admin-secondary" onClick={refresh}>
          刷新任务
        </button>
      </div>
      <p>
        {version} · {config.model} ·{" "}
        {agent
          ? agentIds.map((id) => id + " " + agentTasks[id].title).join("、")
          : memory
            ? "12 道合成题，每题运行基础与语义两组"
            : "Vue 固定公开文档 40 题，原文路线 B"}
        。使用隔离环境，真实请求会产生费用。
      </p>
      <p>
        {baseline ? "对照已固定基线 " + baseline.version + " · 批次 " + baseline.batch : "可先固定历史报告作为基线。"}{" "}
        题号留空运行全部。
      </p>
      {spec ? (
        <div className="job-confirm">
          <strong>确认本批次费用上限</strong>
          <p>
            {version} · {config.model} · {spec.questions?.join("、") ?? "全部题目"} ·
            {memory
              ? (spec.questions?.length ?? 12) * 2 + " 组"
              : (spec.questions?.length ?? (agent ? agentIds.length : 40)) + " 题"}{" "}
            ·{" "}
            {Object.entries(labels)
              .map(([k, label]) => label + " " + number(spec.budget[k]))
              .join("　")}
          </p>
          <p>
            将发送
            {agent ? "固定日志、合成项目与工具回执" : memory ? "合成对话和隔离记忆" : "公开文档片段和合成问题"}
            及必要上下文。额度不足即停，已发生的调用仍计费。
          </p>
          <button className="admin-primary" disabled={busy} onClick={() => send()}>
            确认并启动
          </button>{" "}
          <button className="admin-secondary" disabled={busy} onClick={() => setSpec(null)}>
            返回修改
          </button>
        </div>
      ) : (
        <form className="job-line" onSubmit={prepare}>
          <label>
            题号
            <input
              defaultValue={draft.numbers}
              name="numbers"
              maxLength={150}
              placeholder={agent ? "例如 W01、W03" : memory ? "例如 02、04" : "例如 24、32"}
            />
          </label>
          {Object.entries(labels).map(([k, label]) => (
            <label key={k}>
              {label}上限
              <input defaultValue={draft[k]} required type="number" min={1} max={2147483647} name={k} />
            </label>
          ))}
          <button className="admin-primary" disabled={busy}>
            核对任务
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      <h3>最近任务</h3>
      {list.length ? (
        <ul>
          {list.slice(0, expanded ? 30 : 3).map((job) => (
            <Job key={job.id} job={job} suite={suite} onStop={send} />
          ))}
        </ul>
      ) : (
        <p>最近 30 个任务中暂无该题集记录。</p>
      )}
      {list.length > 3 && (
        <button className="admin-secondary" onClick={() => setExpanded(!expanded)}>
          {expanded ? "收起任务" : "查看全部 " + list.length + " 个任务"}
        </button>
      )}
    </section>
  );
}
