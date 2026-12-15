import { MemoryReports } from "./memory-reports.jsx";
import { memorySuite } from "../../../src/admin/memory-report.js";
import { MemoryTrials } from "./memory-trials.jsx";
import { memoryTrials } from "../../../src/admin/memory-trials.js";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { adminSession } from "../../../src/admin/auth.js";
import { evaluationReports } from "../../../src/admin/operations-center.js";
import { fixedCases } from "../../../src/admin/evaluation-suite.js";
import { AdminShell, PageHeader, Timestamp } from "../components.jsx";

const statuses = { passed: "通过", failed: "失败", skipped: "已跳过", pending: "未运行" };

export default async function EvaluationsPage() {
  const session = await adminSession(await headers());
  if (!session) redirect("/admin");
  const all = await evaluationReports(session);
  const memory = all.filter(r => r.suite === memorySuite);
  const reports = all.filter(r => r.suite !== memorySuite);
  return <AdminShell email={session.email} current="evaluations">
    <PageHeader title="固定回归评测" description="对照记忆评测批次，查看隔离环境固定回归报告。" />
    <MemoryTrials initial={await memoryTrials(session)} />
    {memory.length > 0 && <MemoryReports reports={memory} />}
    {reports.length ? reports.map((report) => <section className="admin-panel admin-detail" key={report.id}>
      <div className="admin-detail-header">
        <div><h2>{report.version}</h2><p><Timestamp date={new Date(report.recordedAt)} /></p></div>
        <p>{report.mode === "linux-sandbox" ? "Linux 沙箱" : "模拟沙箱"} · {report.cases.filter(({ status }) => status === "passed").length} / {report.cases.length} 通过</p>
      </div>
      <table className="admin-table">
        <thead><tr><th scope="col">用例</th><th scope="col">结果</th><th scope="col">隔离环境运行 ID</th></tr></thead>
        <tbody>{report.cases.map(({ id, status, runId }) => <tr key={id}>
          <td>{fixedCases[id] ?? id}</td><td>{statuses[status]}</td><td className="admin-id">{runId ?? "—"}</td>
        </tr>)}</tbody>
      </table>
    </section>) : <section className="admin-panel"><p className="admin-empty">暂无固定回归报告。隔离环境运行固定回归并导入报告后即可查看。</p></section>}
  </AdminShell>;
}
