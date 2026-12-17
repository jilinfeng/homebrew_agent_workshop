import Link from "next/link";
import { storageRanking } from "../../../src/resources/inventory.js";
import { StorageSummary, quotaLabel, size } from "../../storage-summary.jsx";

export default async function Storage({ session, storage, scan }) {
  if (storage) return <section className="admin-panel admin-configuration">
    <h2>工作区存储</h2>
    <StorageSummary data={storage}/>
  </section>;

  let report;
  if (scan) {
    try {
      report = await storageRanking(session);
    } catch (error) {
      console.error("Storage inventory unavailable", error.code ?? error.name);
    }
  }
  return <section className="admin-panel admin-configuration">
    <h2>平台存储</h2>
    <form action="/admin/resources" className="admin-filters">
      <button className="admin-secondary" name="storage" value="1">{scan ? "刷新统计" : "统计全部工作区"}</button>
      <span>按需扫描，只统计大小，不读取文件正文。</span>
    </form>
    {scan && !report && <p role="alert">统计未完成，请稍后重试。</p>}
    {report && <>
      <p>共 {report.items.length} 个工作区 · {report.full} 个已达配额上限</p>
      <StorageSummary data={report.storage} platform/>
      <h3>工作区占用排行</h3>
      <div style={{overflowX:"auto"}}>
        <table className="admin-table">
          <thead><tr><th>工作区</th><th>统计合计约</th><th>计入配额 / 上限</th></tr></thead>
          <tbody>{report.items.map(({ id, email, storage: data }) =>
            <tr key={id}>
              <td><Link href={"/admin/resources?workspace="+id}>{email}</Link></td>
              <td title={data.total+" B"}>{size(data.total)}</td>
              <td>{quotaLabel(data)} {data.limit != null && data.quota >= data.limit && <strong className="admin-status admin-status-failed">已达上限</strong>}</td>
            </tr>)}</tbody>
        </table>
      </div>
    </>}
  </section>;
}
