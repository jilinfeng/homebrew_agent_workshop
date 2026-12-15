import Link from "next/link";
import { Reports } from "./reports.jsx";
import { knowledgeSuite } from "../../../src/admin/knowledge-report.js";
import { memorySuite } from "../../../src/admin/memory-report.js";
import { MemoryTrials } from "./memory-trials.jsx";
import { memoryTrials } from "../../../src/admin/memory-trials.js";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { adminSession } from "../../../src/admin/auth.js";
import { evaluationReports } from "../../../src/admin/operations-center.js";
import { fixedCases, suiteVersion } from "../../../src/admin/evaluation-suite.js";
import { AdminShell, PageHeader, Timestamp } from "../components.jsx";

const statuses = { passed: "通过", failed: "失败", skipped: "已跳过", pending: "未运行" };

export default async function EvaluationsPage({ searchParams }) {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const all = await evaluationReports(session);
  const groups = {
    memory: all.filter((r) => r.suite === memorySuite),
    knowledge: all.filter((r) => r.suite === knowledgeSuite),
    fixed: all.filter((r) => !r.suite && r.version === suiteVersion),
  };
  const tabs = { memory: "记忆双组", knowledge: "知识库", fixed: "固定回归评测" };
  const { suite } = await searchParams;
  const active =
    typeof suite === "string" && Object.hasOwn(tabs, suite)
      ? suite
      : (Object.keys(groups).find((key) => groups[key].length) ?? "memory");
  const reports = groups[active];
  const unknown = all.length - Object.values(groups).flat().length;
  return (
    <AdminShell email={session.email} current="evaluations">
      <PageHeader
        title="评测中心"
        description="各题集共享最近 30 份导入报告。选择基线查看逐题变化，复测在隔离环境执行。"
      />
      <nav className="eval-tabs" aria-label="选择评测题集">
        {Object.entries(tabs).map(([key, name]) => (
          <Link key={key} href={"/admin/evaluations?suite=" + key} aria-current={active === key ? "page" : undefined}>
            {name} · {groups[key].length}
          </Link>
        ))}
      </nav>
      {unknown > 0 && <p>另有 {unknown} 份暂不支持的题集报告。</p>}
      {!reports.length ? (
        <section className="admin-panel admin-detail">
          <h2>暂无{tabs[active]}报告</h2>
          <p>请在隔离环境完成评测，由运维通过迁移容器导入脱敏报告。</p>
          <code>node src/admin/evidence.js evaluation /evidence/report.json</code>
        </section>
      ) : active !== "fixed" ? (
        <Reports key={active} reports={reports} />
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
