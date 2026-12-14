"use client";

import { useEffect, useState } from "react";

const endpoint = "/api/admin/operations/memory-trials";
const labels = {
  queued: "排队中", running: "整理中", expired: "请求过期，请重新检查", checked: "已检查，未调用模型",
  notReady: "会话未空闲或尚未到期", disabled: "授权已变更", sent: "模型调用完成，请核对写入",
  failed: "检查失败，请核对用量", global: "平台间隔或额度限制", busy: "前台忙，请稍后重试",
  cooldown: "账号或范围冷却中", budget: "额度不足",
};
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
    <p role="status">{error || (row && `待处理 ${row.pending} 条 · ${labels[row.status] ?? "未手动触发"}`)}</p>
  </section>;
}
