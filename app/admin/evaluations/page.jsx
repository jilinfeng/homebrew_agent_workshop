import { AgentReports } from "./agent-reports.jsx";
import manifest from "../../../package.json";
import { EvaluationJobs } from "./jobs.jsx";
import { evaluationJobs } from "../../../src/admin/evaluation-jobs.js";
import Link from "next/link";
import { Reports, OfflineRun } from "./reports.jsx";
import { MemoryTrials } from "./memory-trials.jsx";
import { memoryTrials } from "../../../src/admin/memory-trials.js";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { adminSession } from "../../../src/admin/auth.js";
import { evaluationTabs as tabs, evaluationFilters, evaluationReports } from "../../../src/admin/operations-center.js";
import { fixedCases } from "../../../src/admin/evaluation-suite.js";
import { AdminShell, PageHeader, Timestamp } from "../components.jsx";

const statuses = {
  passed: "通过",
  failed: "失败",
  skipped: "已跳过",
  pending: "未运行",
};

export default async function EvaluationsPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const params = await searchParams;
  const filters = evaluationFilters(
    new URLSearchParams(Object.entries(params).filter(([, v]) => typeof v === "string")),
    false,
  );
  const {
    items: reports,
    counts,
    total,
    page,
    pageSize,
    suite: active,
    versions,
    baseline,
  } = await evaluationReports(session, filters);
  const query = new URLSearchParams({
    suite: active,
    version: filters.version,
    q: filters.q,
    pageSize: String(pageSize),
  });
  if (baseline) query.set("base", baseline.id);
  const href = (next) => "/admin/evaluations?" + new URLSearchParams({ ...Object.fromEntries(query), ...next });
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <AdminShell email={session.email} current="evaluations">
      <PageHeader title="评测中心" description="按版本查找历史报告，固定基线后可跨页对照。" />
      <form className="eval-search admin-panel" action="/admin/evaluations" key={query.toString()}>
        <input type="hidden" name="suite" value={active} />
        {baseline && <input type="hidden" name="base" value={baseline.id} />}
        <label>
          版本
          <select name="version" defaultValue={filters.version}>
            <option value="">全部版本</option>
            {versions.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          搜索报告
          <input name="q" maxLength={80} defaultValue={filters.q} placeholder="提交、模型、环境、批次或 ID" />
        </label>
        <label>
          每页
          <select name="pageSize" defaultValue={pageSize}>
            {[...new Set([5, 10, 20, 30, pageSize])].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <button>查询</button>
        <Link href={"/admin/evaluations?suite=" + active}>重置</Link>
      </form>
      <nav className="eval-tabs" aria-label="选择评测题集">
        {Object.entries(tabs).map(([key, name]) => (
          <Link
            key={key}
            href={href({
              suite: key,
              base: key === active ? (baseline?.id ?? "") : "",
            })}
            aria-current={active === key ? "page" : undefined}
          >
            {name} · {counts[key] ?? 0}
          </Link>
        ))}
      </nav>
      <nav className="eval-tabs" aria-label="报告分页">
        {page > 1 && <Link href={href({ page: page - 1 })}>上一页</Link>}
        <span>
          共 {total} 份 · 第 {page} / {pages} 页
        </span>
        {page < pages && <Link href={href({ page: page + 1 })}>下一页</Link>}
        {baseline && (
          <Link href={href({ base: "", page })}>
            取消固定基线 · {baseline.version} #{baseline.batch}
          </Link>
        )}
      </nav>
      {counts.unknown > 0 && <p>另有 {counts.unknown} 份暂不支持的题集报告。</p>}
      {active !== "fixed" && (
        <EvaluationJobs
          version={"v" + manifest.version}
          key={active + (baseline?.id ?? "") + (params.retest ?? "")}
          prefill={
            typeof params.retest === "string" &&
            (active === "agent" ? /^W0[123](,W0[123]){0,2}$/ : /^\d{2}(,\d{2}){0,39}$/).test(params.retest)
              ? params.retest
              : ""
          }
          suite={active}
          initial={await evaluationJobs(session)}
          baseline={baseline}
        />
      )}
      {(active === "memory" || active === "knowledge") && <OfflineRun key={active} suite={active} />}
      {!reports.length ? (
        <section className="admin-panel admin-detail">
          <h2>暂无{tabs[active]}报告</h2>
          <p>可重置筛选条件，或由运维导入隔离环境的脱敏报告。</p>
          <code>node src/admin/evidence.js evaluation /evidence/report.json</code>
        </section>
      ) : active === "agent" ? (
        <AgentReports
          key={query.toString() + page + reports[0].id + params.result}
          reports={reports}
          resultId={params.result}
          pinned={baseline}
          pinUrl={href({ page })}
        />
      ) : active !== "fixed" ? (
        <Reports
          key={query.toString() + page + reports[0].id}
          reports={reports}
          resultId={typeof params.result === "string" ? params.result : null}
          pinned={baseline}
          pinUrl={href({ page })}
        />
      ) : (
        reports.map((report) => (
          <section className="admin-panel admin-detail" key={report.id}>
            <div className="admin-detail-header">
              <div>
                <h2>{report.version}</h2>
                <p>
                  <Timestamp date={new Date(report.recordedAt)} />
                </p>
              </div>
              <p>
                {report.mode === "linux-sandbox" ? "Linux 沙箱" : "模拟沙箱"} ·{" "}
                {report.cases.filter(({ status }) => status === "passed").length} / {report.cases.length} 通过
              </p>
            </div>
            <table className="admin-table">
              <thead>
                <tr>
                  <th scope="col">用例</th>
                  <th scope="col">结果</th>
                  <th scope="col">隔离环境运行 ID</th>
                </tr>
              </thead>
              <tbody>
                {report.cases.map(({ id, status, runId }) => (
                  <tr key={id}>
                    <td>{fixedCases[id] ?? id}</td>
                    <td>{statuses[status]}</td>
                    <td className="admin-id">{runId ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))
      )}
      {active === "memory" && <MemoryTrials initial={await memoryTrials(session)} />}
    </AdminShell>
  );
}
