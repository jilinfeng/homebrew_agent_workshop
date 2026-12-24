"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { retentionKinds, fileKinds } from "../../../src/resources/retention.js";
import { size } from "../../storage-summary.jsx";

const status = { interrupted:"执行中断，实际删除量未知，请核对备份和当前存储", pending:"等待执行", completed:"已完成", failed:"执行失败，请重新预览", stale:"条件已变化，请重新预览" };
const errors = {
  staleCleanup:"策略已更新、预览过期或已有批次执行中。请刷新并重新预览。",
  workspaceBusy:"工作区有未结束的运行或待交付内容，请稍后重试。",
  invalidReason:"请填写操作原因。", invalidRetention:"请检查保留天数或重新预览。",
};
async function request(action, data) {
  const res = await fetch("/api/admin/resources/"+action, data ? {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(data),
  } : {cache:"no-store"});
  const result = await res.json();
  if (!res.ok) throw new Error(errors[result.error] ?? "请求未完成，请刷新确认最新状态。");
  return result;
}

export function Retention({ workspace, initial }) {
  const router = useRouter();
  const [settings,setSettings] = useState(initial);
  const [kind,setKind] = useState("runtime");
  const [preview,setPreview] = useState(null);
  const [busy,setBusy] = useState(true);
  useEffect(() => { setBusy(false); },[]);
  const [notice,setNotice] = useState("");
  const pending = settings.history.some(item => item.status === "pending");
  const refresh = () => request("retention?workspace="+workspace);
  useEffect(() => {
    if (!pending) return;
    let stopped = false;
    const timer = setInterval(async () => {
      try {
        const latest = await refresh();
        if (!stopped) {
          setSettings(latest);
          if (!latest.history.some(item => item.status === "pending")) router.refresh();
        }
      } catch {
        if (!stopped) setNotice("更新失败，请刷新页面核对执行状态。");
      }
    },3000);
    return () => { stopped=true; clearInterval(timer); };
  },[pending,workspace]);

  async function run(operation) {
    setBusy(true);
    setNotice("");
    try { await operation(); }
    catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  }

  function save(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const days = Object.fromEntries(Object.keys(retentionKinds).map(key => [key,Number(form.get(key))]));
    return run(async () => {
      setSettings(await request("retention",{ days,version:settings.version,reason:form.get("reason") }));
      setNotice("保留策略已更新。未启动清理。");
    });
  }

  function execute(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (!window.confirm("确认清理当前工作区的 "+preview.items.length+" 项"+retentionKinds[kind]+"？清理后无法在页面撤销。")) return;
    return run(async () => {
      const { workspace,kind,id,version,stamp,digest,signature } = preview;
      const ticket = { workspace,kind,id,version,stamp,digest,signature };
      await request("cleanup",{...ticket,confirm:true,reason:form.get("reason")});
      setPreview(null);
      setSettings(await refresh());
      router.refresh();
    });
  }

  return <section className="admin-panel admin-usage-budget retention">
    <h2>{workspace ? "清理预览与执行" : "平台保留策略"}</h2>
    {!workspace ? <>
      <p>按天设置到期条件，范围 1 至 3650 天。保存仅影响后续预览。进入单个工作区手动确认后才会清理。</p>
      <form method="post" onSubmit={save} key={settings.version}>
        <fieldset disabled={busy} className="admin-usage-budget-fields">
          {Object.entries(retentionKinds).map(([key,label]) => <label key={key}>{label}（天）
            <input type="number" min="1" max="3650" name={key} required defaultValue={settings.days[key]}/>
          </label>)}
          <label>变更原因<input required name="reason" maxLength={500}/></label>
          <div><button className="admin-primary">保存保留策略</button></div>
        </fieldset>
      </form>
    </> : <>
      <p>每次仅处理当前工作区的一类数据，最多 100 项。有效引用、普通会话和已登记的产物会保留。</p>
      <div className="retention-actions">
        <label>数据类型<select value={kind} disabled={busy} onChange={e => {
          setKind(e.target.value); setPreview(null); setNotice("");
        }}>{Object.entries(retentionKinds).map(([k,label]) =>
          <option value={k} key={k}>{label} · {settings.days[k]} 天</option>)}</select></label>
        <button type="button" className="admin-secondary" disabled={busy || pending} onClick={() => run(async () => {
          setPreview(null);
          const current = await refresh();
          setSettings(current);
          const result = await request("preview",{workspace,kind});
          if (current.version !== result.version) throw new Error(errors.staleCleanup);
          setPreview(result);
        })}>生成清理预览</button>
      </div>
      {preview && <div className="cleanup-preview">
        <strong>{preview.items.length} 项 · {fileKinds.includes(kind) ? "文件大小" : "记录大小约"} {size(preview.bytes)}</strong>
        <p>截止 {new Date(preview.cutoff).toLocaleString("zh-CN")}，预览有效期 10 分钟。{preview.more && "还有更多候选项，处理后可再次预览。"}</p>
        {kind==="temporary" && <p>包括临时会话及关联运行和事件。失去引用的图片和会话文件需另行预览。</p>}
        {kind==="traces" && <p>只移除诊断快照，保留用量账本。记录大小不等于磁盘释放量。</p>}
        {preview.items.length > 0 && <>
          <details><summary>查看清单（标识前缀与大小）</summary>
            <ul>{preview.items.map(item => <li key={item.id}><code>{item.id}</code> · {size(item.bytes)}</li>)}</ul>
          </details>
          <form method="post" onSubmit={execute} className="retention-actions">
            <label>清理原因<input name="reason" required maxLength={500}/></label>
            <button className="admin-danger" disabled={busy || pending}>确认清理 {preview.items.length} 项</button>
          </form>
        </>}
      </div>}
      {settings.history.length > 0 && <div className="cleanup-history">
        <strong>最近清理批次</strong>
        <a href={"/admin/audit?workspace="+workspace}>查看审计记录</a>
        {settings.history.map(item => <p key={item.id}>
          <code>{item.id.slice(0,8)}</code> · {new Date(item.created).toLocaleString("zh-CN")} · {retentionKinds[item.kind]} · {status[item.status]}{item.status !== "interrupted" && <> · 已处理 {item.removed} 项（{size(item.bytes)}）</>}
        </p>)}
      </div>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
