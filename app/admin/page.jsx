import { headers } from "next/headers";
import Link from "next/link";
import { ArrowUpRight, Search } from "lucide-react";
import { adminSession } from "../../src/admin/auth.js";
import { runConfiguration } from "../../src/admin/configuration.js";
import { listRunNotifications, listRuns, listWorkspaces } from "../../src/admin/operations.js";
import { AdminShell, BackLink, InvalidFilters, PageHeader, Pagination, Timestamp, pageFilters, url, workspaceSections } from "./components.jsx";
import { CancelRun, SignIn } from "./forms.jsx";

const statuses = {
  queued: "排队中", running: "运行中", publishing: "交付中", completed: "已完成",
  failed: "失败", cancelled: "已取消", skipped: "已跳过",
};
const diagnostics = {
  cancelling: "正在取消", waitingApproval: "等待人工确认", resuming: "正在恢复执行", publishing: "正在交付产物",
  stopped: "运行已停止", interrupted: "执行中断", approvalRejected: "确认被拒绝", approvalExpired: "确认已过期",
  approvalOutcomeUnknown: "工具结果待人工核对", chatSandboxUnavailable: "沙箱暂不可用", chatSandboxQuotaExceeded: "沙箱额度不足",
  artifactDeliveryExpired: "产物交付超时", failed: "运行失败",
  toolDisabled: "工具已停用", workDirectoryMissing: "项目文件不可用",
};
const outcomes = {
  executed: "已执行", unknown: "待核对", rejected: "已拒绝", expired: "已过期", cancelled: "已取消", changed: "已重新发起", failed: "失败", disabled: "工具已停用",
};
const models = { deepseek: "DeepSeek", glm: "GLM", qwen: "Qwen" };

function WorkspaceList({ filters, result, section }) {
  const target = workspaceSections.find(({ id }) => id === section);
  return <>
    {target && <BackLink href="/admin">工作区管理</BackLink>}
    <PageHeader title={target ? "切换工作区" : "工作区管理"}
      description={target ? `选择账号，打开该工作区的「${target.label}」。` : "按账号查找工作区，管理运行、模型与能力、预算、配额和审计记录。"} />
    <section className="admin-panel" aria-label="个人工作区">
      <form className="admin-filters" action="/admin">
        {target && <input type="hidden" name="section" value={target.id} />}
        <label>查找工作区<input name="q" defaultValue={filters.q} maxLength={254} placeholder="账号邮箱或工作区 ID" /></label>
        <button className="admin-primary" type="submit"><Search size={16} />查找</button>
        {filters.q && <Link className="admin-secondary" href={url("/admin", { section: target?.id })}>清除筛选</Link>}
      </form>
      {result.items.length ? <table className="admin-table">
        <thead><tr><th scope="col">账号邮箱</th><th scope="col">工作区 ID</th><th scope="col">操作</th></tr></thead>
        <tbody>{result.items.map(({ id, email }) => <tr key={id}>
          <td className="admin-emphasis">{email}</td>
          <td className="admin-id">{id}</td>
          <td><div className="admin-workspace-actions">
            {(target ? [target] : workspaceSections.slice(0, 2)).map(({ path, label }) =>
              <Link key={path} className="admin-action" href={url(path, { workspace: id, q: filters.q })}>
                {label}<ArrowUpRight size={15} />
              </Link>)}
          </div></td>
        </tr>)}</tbody>
      </table> : <p className="admin-empty">未找到匹配的工作区。</p>}
      <Pagination path="/admin" filters={{ q: filters.q, page: filters.page, section: target?.id }} hasMore={result.hasMore} />
    </section>
  </>;
}

function Status({ run }) {
  return <>
    <span className={`admin-status admin-status-${run.status}`}>{statuses[run.status]}</span>
    {run.diagnostic && <span className="admin-cell-note">{diagnostics[run.diagnostic]}</span>}
  </>;
}

async function RunDetail({ session, workspace, run }) {
  const [snapshot, notifications] = await Promise.all([
    runConfiguration(session, workspace, run.id, run.kind),
    listRunNotifications(session, workspace, run.id, run.kind),
  ]);
  const deliveryStatus = { pending: "待发送", sending: "发送中", retrying: "等待重试", sent: "已发送",
    failed: "投递失败", unknown: "结果待核对", skipped: "已跳过" };
  const deliveryEvent = { approval: "待人工确认", failed: "运行失败", completed: "运行完成" };
  return <section className="admin-panel admin-detail" aria-labelledby="run-details">
    <div className="admin-detail-header">
      <div><h2 id="run-details">运行详情</h2><p className="admin-id">{run.id}</p></div>
      <div className="admin-header-actions">
        <Link className="admin-secondary" href={url("/admin/runs", { workspace, run: run.id, kind: run.kind })}>查看运行时间线<ArrowUpRight size={15} /></Link>
        <Link className="admin-secondary" href={url("/admin/usage", { workspace, run: run.id, kind: run.kind })}>查看用量<ArrowUpRight size={15} /></Link>
        <Link className="admin-secondary" href={url("/admin/audit", { workspace, run: run.id })}>查看此运行的审计<ArrowUpRight size={15} /></Link>
      </div>
    </div>
    <dl>
      <div><dt>{run.kind === "chat" ? "会话 ID" : "任务 ID"}</dt><dd className="admin-id">{run.sourceId ?? "—"}</dd></div>
      <div><dt>最近审批 ID</dt><dd className="admin-id">{run.approvalId ?? "—"}</dd></div>
      <div><dt>工具调用 ID</dt><dd className="admin-id">{run.toolCallId ?? "—"}</dd></div>
      <div><dt>审批结果</dt><dd>{outcomes[run.approvalOutcome] ?? "—"}</dd></div>
      {run.kind === "automation" && <>
        <div><dt>开始时间</dt><dd><Timestamp date={run.startedAt} /></dd></div>
        <div><dt>结束时间</dt><dd><Timestamp date={run.finishedAt} /></dd></div>
      </>}
    </dl>
    {snapshot && <dl aria-label="运行生效配置">
      {[
        ["平台配置版本", snapshot.platformVersion], ["工作区覆盖版本", snapshot.workspaceVersion],
        ["Skill 版本 ID", snapshot.skillVersion], ["模型凭据版本", snapshot.modelCredential],
        ["搜索凭据版本", snapshot.webCredential], ["Context7 凭据版本", snapshot.context7Credential],
      ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="admin-id">{value ?? "—"}</dd></div>)}
    </dl>}
    {notifications.length > 0 && <section aria-label="通知投递">
      <h3>通知投递</h3>
      <table className="admin-table">
        <thead><tr><th scope="col">事件</th><th scope="col">状态 / 尝试次数</th><th scope="col">投递目标版本</th></tr></thead>
        <tbody>{notifications.map((notice) => <tr key={notice.id}>
          <td>{notice.channel === "telegram" ? "Telegram" : "飞书"} · {deliveryEvent[notice.event_type]}<span className="admin-cell-note admin-id">{notice.event_id}</span></td>
          <td>{deliveryStatus[notice.status]} · {notice.attempts}<span className="admin-cell-note">{notice.result_code ?? ""}</span></td>
          <td className="admin-id">{notice.destination_revision}</td>
        </tr>)}</tbody>
      </table>
    </section>}
  </section>;
}

function Runs({ session, workspace, filters, result }) {
  const base = { workspace: workspace.id, q: filters.q };
  const [selected] = result.items;
  return <>
    <section className="admin-panel" aria-label="运行记录">
      <form className="admin-filters" action="/admin">
        <input type="hidden" name="workspace" value={workspace.id} />
        {filters.q && <input type="hidden" name="q" value={filters.q} />}
        <label>运行 ID<input name="run" defaultValue={filters.run ?? ""} maxLength={36} placeholder="按运行 ID 筛选" /></label>
        <button className="admin-primary" type="submit"><Search size={16} />查找</button>
        {filters.run && <Link className="admin-secondary" href={url("/admin", base)}>清除筛选</Link>}
      </form>
      {result.items.length ? <table className="admin-table">
        <thead><tr><th scope="col">运行 ID</th><th scope="col">类型 / 模型</th><th scope="col">状态</th><th scope="col">创建时间 UTC+8</th><th scope="col">操作</th></tr></thead>
        <tbody>{result.items.map((run) => <tr key={`${run.kind}-${run.id}`}>
          <td><Link className="admin-id" href={url("/admin", { ...base, run: run.id })}>{run.id}</Link></td>
          <td>{run.kind === "chat" ? "聊天" : "自动化"}<span className="admin-cell-note">{models[run.model]}</span></td>
          <td><Status run={run} /></td>
          <td className="admin-date"><Timestamp date={run.createdAt} /></td>
          <td>{run.canCancel ? <CancelRun workspace={workspace.id} run={run.id} /> : "—"}</td>
        </tr>)}</tbody>
      </table> : <p className="admin-empty">未找到匹配的运行。</p>}
      <Pagination path="/admin" filters={{ ...base, run: filters.run, page: filters.page }} hasMore={result.hasMore} />
    </section>
    {filters.run && selected && <RunDetail session={session} workspace={workspace.id} run={selected} />}
  </>;
}

export default async function AdminPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) return <SignIn />;
  const params = await searchParams;
  const filters = pageFilters(params);
  let space;
  let content = <InvalidFilters path="/admin" />;
  if (filters && !filters.workspace) {
    content = <WorkspaceList section={params.section} filters={filters} result={await listWorkspaces(session, filters)} />;
  }
  if (filters?.workspace) {
    space = (await listWorkspaces(session, { workspace: filters.workspace })).items[0];
    content = space ? <Runs session={session} workspace={space} filters={filters} result={await listRuns(session, filters)} />
      : <div className="admin-panel admin-empty"><p>工作区不存在。</p><BackLink href="/admin">返回工作区</BackLink></div>;
  }
  return <AdminShell email={session.email} current="workspaces" space={space} query={filters?.q}>{content}</AdminShell>;
}
