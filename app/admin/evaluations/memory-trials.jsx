"use client";

import { useEffect, useState } from "react";
import { trialLabels } from "../trial-labels.js";

const endpoint = "/api/admin/operations/memory-trials";
const formatTime = value => new Date(value).toLocaleString("zh-CN", {
  timeZone: "Asia/Shanghai", hour12: false, month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});

function BatchStatus({ name, snapshot }) {
  const { reservation, reasons, retryAt } = snapshot;
  return <div className="trial-batch">
    <strong>{name} · 预留 {reservation.toLocaleString("zh-CN")} Token</strong>
    {reasons.length ? <>
      <span className="trial-blocked">{reasons.map(reason => trialLabels[reason]).join("，")}</span>
      <span>{retryAt ? `预计最早可重试 ${formatTime(Math.ceil(Date.parse(retryAt) / 1000) * 1000)}` : "前台结束后请刷新队列"}</span>
    </> : <span>当前无平台限制</span>}
  </div>;
}

function TrialDiagnostics({ row }) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    async function inspect() {
      try {
        const response = await fetch(endpoint + "/" + row.workspace, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) setResult({ row, data });
      } catch {
        if (!controller.signal.aborted) setResult({ row });
      }
    }
    inspect();
    return () => controller.abort();
  }, [row]);
  if (result?.row !== row) return <p role="status">正在核对平台额度…</p>;
  if (!result.data) return <p role="alert">无法读取平台额度，请刷新队列并确认测试账号授权。</p>;
  const { standard, expanded } = result.data;
  return <section className="trial-diagnostics" aria-label="平台整理调度诊断" aria-live="polite">
    <div className="admin-detail-header">
      <strong>平台整理余量 · 滚动 24 小时</strong>
      <small>北京时间 {formatTime(standard.checkedAt)} 更新</small>
    </div>
    <dl>
      <div><dt>剩余次数</dt><dd>{standard.remainingCalls} / {standard.callLimit}</dd></div>
      <div><dt>剩余 Token</dt><dd>{standard.remainingTokens.toLocaleString("zh-CN")} / {standard.tokenLimit.toLocaleString("zh-CN")}</dd></div>
    </dl>
    <BatchStatus name="常规批次" snapshot={standard} />
    {expanded && <BatchStatus name="扩展批次" snapshot={expanded} />}
    <small>仅预估平台限制。实际批次、候选条件、账号冷却与预算由 Worker 在执行时核对。刷新不会触发整理。</small>
  </section>;
}

const active = status => status === "running" || status === "queued";
const keyOf = row => row.workspace + "/" + (row.project ?? "personal");

export function MemoryTrials({ initial }) {
  const [items, setItems] = useState(initial);
  const [selected, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const row = items.find(item => keyOf(item) === selected);
  async function refresh() {
    try {
      const res = await fetch(endpoint, { cache: "no-store" });
      if (!res.ok) throw new Error();
      setItems((await res.json()).items);
      setError("");
    } catch {
      setError("刷新失败，请检查管理员登录状态。");
    }
  }
  useEffect(() => {
    if (busy || !items.some(item => active(item.status))) return;
    const timer = setTimeout(refresh, 4000);
    return () => clearTimeout(timer);
  }, [items, busy]);
  async function submit(event) {
    event.preventDefault();
    if (!row || busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const res = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: row.workspace, project: row.project,
          idle: Number(data.get("idle")), account: Number(data.get("account")), scope: Number(data.get("scope")) }),
      });
      if (!res.ok) throw new Error();
      await refresh();
    } catch {
      setError("未能确认提交。请刷新核对授权、待处理数和运行状态。");
    } finally {
      setBusy(false);
    }
  }
  return <section className="admin-panel admin-detail">
    <div className="admin-detail-header">
      <h2>记忆整理评测</h2>
      <button type="button" className="admin-secondary" disabled={busy} onClick={refresh}>刷新队列</button>
    </div>
    <p>仅限已授权的 memory-eval-…@example.test 测试账号。只检查所选范围一次，可能产生模型费用。等待时间仅本次有效，平台调用间隔和额度仍生效。</p>
    {items.length ? <form className="trial-controls" onSubmit={submit}>
      <label>测试账号与范围
        <select required value={row ? selected : ""} onChange={e => select(e.target.value)} disabled={busy}>
          <option value="">请选择待测范围</option>
          {items.map(item => <option key={keyOf(item)} value={keyOf(item)}>{item.email} · {item.project ?? "个人"}</option>)}
        </select>
      </label>
      {[["idle","会话空闲",1800],["account","账号冷却",21600],["scope","范围冷却",43200]].map(([name,label,max]) =>
        <label key={name}>{label}（秒）<input type="number" name={name} min={0} max={max} required defaultValue={0} /></label>)}
      <button type="submit" className="admin-primary" disabled={!row?.pending || busy || items.some(item =>
        item.workspace === row?.workspace && active(item.status))}>触发一次整理</button>
    </form> : <p>暂无评测队列。请先用测试账号开启自动整理并完成对话。</p>}
    <p role="status">{error || (row && `待处理 ${row.pending} 条 · 最近请求 ${trialLabels[row.status] ?? "未手动触发"}`)}</p>
    {row && !error && <TrialDiagnostics row={row} />}
  </section>;
}
