import Link from "next/link";
import { storageRanking } from "../../../src/resources/inventory.js";
import { StorageSummary, quotaLabel, size } from "../../storage-summary.jsx";

export default async function Storage({ session, storage, scan }) {
  if (storage) return <section className="admin-panel admin-configuration resource-storage">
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
  return <section className="admin-panel admin-configuration resource-storage">
    <form action="/admin/resources" className="storage-heading">
      <h2>平台存储</h2>
      <button className="admin-secondary" name="storage" value="1">{scan ? "刷新统计" : "统计全部工作区"}</button>
    </form>
    {!scan && <p>查看各工作区的存储构成与占用排行。只统计大小，不读取文件正文。</p>}
    {scan && !report && <p role="alert">统计未完成，请稍后重试。</p>}
    {report && <>
      <StorageSummary data={report.storage} platform count={report.items.length} full={report.full}/>
      <h3>工作区占用排行</h3>
      <div className="storage-ranking">
        <table className="admin-table">
          <thead><tr><th>工作区</th><th>预估总占用</th><th>计入配额 / 上限</th></tr></thead>
          <tbody>{report.items.map(({ id, email, storage: data }) =>
            <tr key={id}>
              <td><Link href={"/admin/resources?workspace="+id}>{email}</Link></td>
              <td data-label="预估总占用" title={data.total+" B"}>{size(data.total)}</td>
              <td data-label="计入配额">{quotaLabel(data)} {data.limit != null && data.quota >= data.limit && <strong className="admin-status admin-status-failed">已达上限</strong>}</td>
            </tr>)}</tbody>
        </table>
      </div>
    </>}
  </section>;
}
