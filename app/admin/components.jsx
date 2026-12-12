import Link from "next/link";
import { Layers, ArrowLeft, ArrowLeftRight, ChartNoAxesColumn, ChevronLeft, ChevronRight, ClipboardList, Gauge, Settings2, Shield, ListChecks, ListRestart, HeartPulse } from "lucide-react";
import { adminFilters } from "../../src/admin/operations.js";
import { RequestError } from "../../src/workbench/request.js";
import { SignOut } from "./forms.jsx";

export function url(path, filters = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  return params.size ? `${path}?${params}` : path;
}

export function pageFilters(searchParams) {
  try {
    return adminFilters(new URLSearchParams(searchParams));
  } catch (error) {
    if (error instanceof RequestError) return null;
    throw error;
  }
}

const menuGroups = [
  ["工作区", [
    ["workspaces", "/admin", "工作区管理", Layers],
  ]],
  ["平台设置", [
    ["configuration", "/admin/configuration", "模型与能力", Settings2],
    ["usage", "/admin/usage", "用量与默认预算", ChartNoAxesColumn],
    ["resources", "/admin/resources", "资源配额", Gauge],
  ]],
  ["运营与审计", [
    ["health", "/admin/health", "概览", HeartPulse],
    ["runs", "/admin/runs", "运行中心", ListRestart],
    ["evaluations", "/admin/evaluations", "评测", ListChecks],
    ["audit", "/admin/audit", "平台审计", ClipboardList],
  ]],
];

export const workspaceSections = [
  { id: "workspaces", path: "/admin", label: "运行记录" },
  { id: "configuration", path: "/admin/configuration", label: "模型与能力" },
  { id: "usage", path: "/admin/usage", label: "用量与预算" },
  { id: "resources", path: "/admin/resources", label: "资源配额" },
  { id: "audit", path: "/admin/audit", label: "审计记录" },
];

function WorkspaceHeader({ space, current, query }) {
  return <>
    <BackLink href={url("/admin", { q: query })}>工作区管理</BackLink>
    <PageHeader title={space.email} description={`工作区 ID　${space.id}`}>
      <Link className="admin-secondary" href={url("/admin", { section: current })}>
        <ArrowLeftRight size={15} />切换工作区
      </Link>
    </PageHeader>
    <nav className="admin-workspace-nav" aria-label="工作区导航">
      {workspaceSections.map(({ id, path, label }) => <Link key={id}
        href={url(path, { workspace: space.id, q: query })} aria-current={id === current ? "page" : undefined}>
        {label}
      </Link>)}
    </nav>
  </>;
}

export function AdminShell({ email, current, space, query, children }) {
  const active = space ? "workspaces" : current;
  return <div className="admin-shell">
    <aside className="admin-sidebar">
      <div className="admin-brand"><span className="admin-mark"><Shield size={20} /></span>Agent 管理端</div>
      <nav aria-label="管理端导航">
        {menuGroups.map(([group, links]) => <section key={group} aria-label={group}>
          <h2>{group}</h2>
          {links.map(([id, path, label, Icon]) => <Link key={id} href={path} aria-current={id === active ? "page" : undefined}>
            <Icon size={17} />{label}
          </Link>)}
        </section>)}
      </nav>
      <div className="admin-account"><span title={email}>{email}</span><SignOut /></div>
    </aside>
    <main className="admin-main">
      {space && <WorkspaceHeader space={space} current={current} query={query} />}
      {children}
    </main>
  </div>;
}

export function PageHeader({ title, description, children }) {
  return <header className="admin-header">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {children && <div className="admin-header-actions">{children}</div>}
  </header>;
}

export function BackLink({ href, children }) {
  return <Link className="admin-back" href={href}><ArrowLeft size={15} />{children}</Link>;
}

export function Pagination({ path, filters, hasMore }) {
  const { page } = filters;
  if (page === 1 && !hasMore) return null;
  return <nav className="admin-pagination" aria-label="分页">
    {page > 1 && <Link href={url(path, { ...filters, page: page - 1 })}><ChevronLeft size={15} />上一页</Link>}
    <span>第 {page} 页</span>
    {hasMore && <Link href={url(path, { ...filters, page: page + 1 })}>下一页<ChevronRight size={15} /></Link>}
  </nav>;
}

export function InvalidFilters({ path, message = "查询条件无效，请检查工作区 ID、运行 ID 或页码。" }) {
  return <div className="admin-panel admin-empty">
    <p role="alert">{message}</p>
    <Link href={path}>重置筛选</Link>
  </div>;
}

const formatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", hourCycle: "h23",
});

export function Timestamp({ date }) {
  return date ? <time dateTime={date.toISOString()}>{formatter.format(date)}</time> : "—";
}
