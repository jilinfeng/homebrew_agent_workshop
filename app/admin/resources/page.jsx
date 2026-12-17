import { Retention } from "./retention.jsx";
import { retentionSettings } from "../../../src/admin/retention.js";
import Storage from "./storage.jsx";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Search } from "lucide-react";
import { adminSession } from "../../../src/admin/auth.js";
import { listWorkspaces } from "../../../src/admin/operations.js";
import { resourceQuotas } from "../../../src/admin/resources.js";
import { AdminShell, InvalidFilters, PageHeader, Timestamp, pageFilters, url } from "../components.jsx";
import { QuotaForm } from "./quota-form.jsx";

const path = "/admin/resources";
const number = new Intl.NumberFormat("zh-CN");
const reason = {
  resourceWorkspaceQueueFull: "工作区队列已满",
  resourceGlobalQueueFull: "全局队列已满",
  resourceStorageFull: "工作区存储空间不足",
  resourceSandboxInodesFull: "沙箱临时文件数量达到上限（inode）。",
  resourceSandboxStorageFull: "沙箱临时空间不足",
  resourceMemoryFull: "沙箱内存触顶",
  resourcePidsFull: "沙箱进程或线程数触顶",
  timeout: "执行超时",
};
const usage = (used, limit) => limit == null ? number.format(used) : `${number.format(used)} / ${number.format(limit)}`;
const saturated = (used, limit) => limit != null && used >= limit;

function Occupancy({ workspace, policy }) {
  const { effective, usage: counts, storage } = policy;
  const entries = workspace ? [
    ["工作区并发", counts.active, effective.concurrency, "并发已满，新运行排队"],
    ["工作区排队", counts.waiting, effective.queue, "队列已满，新运行会被拒绝"],
    ["工作区存储（字节）", storage.quota, effective.storageBytes, "存储已满，暂停新增写入"],
  ] : [];
  entries.push(
    ["全局并发", counts.globalActive, effective.globalConcurrency, "并发已满，新运行排队"],
    ["全局排队", counts.globalWaiting, effective.globalQueue, "队列已满，新运行会被拒绝"],
  );
  return <table className="admin-table">
    <thead><tr><th scope="col">资源</th><th scope="col">当前用量 / 上限</th><th scope="col">状态</th></tr></thead>
    <tbody>{entries.map(([label, used, limit, full]) => <tr key={label}>
      <td>{label}</td><td>{usage(used, limit)}</td>
      <td>{saturated(used, limit) ? <span className="admin-status admin-status-failed">{full}</span>
        : limit == null ? "未设上限" : "有可用额度"}</td>
    </tr>)}</tbody>
  </table>;
}

export default async function ResourcesPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const filters = pageFilters(await searchParams);
  if (!filters) return <AdminShell email={session.email} current="resources">
    <InvalidFilters path={path} message="请检查工作区 ID。" />
  </AdminShell>;
  const { workspace } = filters;
  const space = workspace && (await listWorkspaces(session, { workspace })).items[0];
  if (workspace && !space) notFound();
  const policy = await resourceQuotas(session, workspace);
  return <AdminShell email={session.email} current="resources" space={space} query={filters.q}>
    {!space && <PageHeader title="平台资源配额" description="查看全局用量，设置全局上限和工作区默认限制。" />}
    <section className="admin-panel" aria-label="当前资源用量">
      {!space && <form className="admin-filters" action={path}>
        <label>工作区 ID<input name="workspace" maxLength={36} placeholder="输入工作区 ID" /></label>
        <button className="admin-primary" type="submit"><Search size={16} />查看工作区配额</button>
      </form>}
      <Occupancy workspace={workspace} policy={policy} />
    </section>
    <Storage session={session} storage={policy.storage} scan={(await searchParams).storage === "1"} />
    <Retention key={workspace ?? "platform"} workspace={workspace} initial={await retentionSettings(session,workspace)}/>
    <QuotaForm key={`${workspace}/${policy.version}/${policy.platformVersion}`} workspace={workspace} policy={policy} />
    <section className="admin-panel admin-usage-budget" aria-label="最近触顶">
      <h2>最近触顶</h2>
      {policy.recent.length ? <table className="admin-table">
        <thead><tr><th scope="col">时间 UTC+8</th><th scope="col">运行 ID</th><th scope="col">原因</th></tr></thead>
        <tbody>{policy.recent.map((item) => <tr key={`${item.kind}/${item.id}/${item.error}`}>
          <td><Timestamp date={new Date(item.at)} /></td>
          <td><Link href={url("/admin", { workspace: item.workspaceId, run: item.id, kind: item.kind })} className="admin-id">{item.id}</Link></td>
          <td>{reason[item.error]}</td>
        </tr>)}</tbody>
      </table> : <p>暂无触顶记录。</p>}
    </section>
  </AdminShell>;
}
