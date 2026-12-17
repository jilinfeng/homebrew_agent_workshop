import styles from "./storage-summary.module.css";

const categories = [
  ["files", "工作区文件", "Workspace files"], ["projects", "项目目录", "Projects"],
  ["artifacts", "已发布产物", "Artifacts"], ["images", "聊天图片原件", "Chat images"],
  ["memories", "个人记忆", "Personal memory"], ["knowledge", "知识库文件", "Knowledge files"],
  ["indexed", "知识库索引", "Knowledge index"], ["pi", "会话运行文件", "Session files"],
  ["sessions", "会话记录", "Sessions"], ["runs", "运行记录", "Runs"],
  ["events", "事件日志", "Events"], ["traces", "诊断快照", "Context traces"],
];

export function size(bytes) {
  const unit = bytes ? Math.min(4, Math.floor(Math.log2(bytes) / 10)) : 0;
  return Number((bytes / 1024 ** unit).toFixed(2)) + " " + ["B","KiB","MiB","GiB","TiB"][unit];
}

export function quotaLabel({quota, limit}, zh = true) {
  if (limit == null) return size(quota) + (zh ? " · 未限额" : " · Unlimited");
  const percent = limit ? Number((100 * quota / limit).toFixed(1)) + "%" : (zh ? "禁止新增" : "No growth");
  return size(quota) + " / " + size(limit) + " · " + percent;
}

export function StorageSummary({ data, zh = true, platform = false }) {
  const t = (cn,en) => zh ? cn : en;
  return <div className={styles.summary}>
    <strong title={data.total + " B"}>{t("统计合计约", "Estimated total")} {size(data.total)}</strong>
    <div>{t("计入配额", "Quota usage")}　{platform ? size(data.quota) : quotaLabel(data, zh)}</div>
    {data.limit > 0 && <progress aria-label={t("配额使用率","Quota usage")} value={Math.min(data.quota,data.limit)} max={data.limit}/>}
    <div>{t("文件合计", "Files")} {size(data.bytes + data.pi)} · {t("数据库记录估算", "Estimated records")} {size(data.records)} · {t("知识库索引", "Knowledge index")} {size(data.indexed)}</div>
    <details open={platform}>
      <summary>{t("分类占比与统计口径", "Breakdown and scope")}</summary>
      {categories.map(([key,cn,en]) => {
        const pct = data.total ? 100 * data[key] / data.total : 0;
        return <div className={styles.row} key={key}>
          <span>{t(cn,en)}</span><span className={styles.track}><i style={{width:pct+"%"}}/></span>
          <span title={data[key]+" B"}>{size(data[key])}</span><span>{Number(pct.toFixed(1))}%</span>
        </div>;
      })}
      <small>{t("配额包含工作区文件、项目、产物、聊天图片、个人记忆、知识库文件和索引。项目含项目记忆，跳过 .git。会话运行文件和数据库记录不计入配额。统计合计不代表磁盘实际占用。",
        "Quota includes files, projects (including project memory), artifacts, images, personal memory and knowledge files and index. Excludes .git, session files and estimated records. Totals differ from disk usage.")}</small>
    </details>
  </div>;
}
