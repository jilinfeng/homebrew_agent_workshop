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

export function StorageSummary({ data, zh = true, platform = false, count, full }) {
  const t = (cn, en) => zh ? cn : en;
  const rows = categories.filter(([key]) => data[key] > 0).sort(([a], [b]) => data[b] - data[a]);
  const capped = data.limit != null && data.quota >= data.limit;
  const ratio = data.limit > 0 ? data.quota / data.limit : null;
  const total = t("预估总占用", "Estimated total");
  const quota = t("计入配额", "Quota usage");
  return <div className={styles.summary}>
    {platform ? <dl className={styles.metrics}>
      {[[total, size(data.total)], [quota, size(data.quota)], ["工作区", count], ["已达上限", full]].map(([label,value]) =>
        <div key={label}><dt>{label}</dt><dd className={label === "已达上限" && full ? styles.full : undefined}>{value}</dd></div>)}
    </dl> : <>
      <div className={styles.line}>
        <span>{quota}</span>
        <strong title={data.quota+" B"}>{size(data.quota)}{data.limit != null && " / "+size(data.limit)}</strong>
        <b className={capped ? styles.full : undefined}>{ratio == null
          ? (capped ? t("禁止新增","No growth") : t("未限额","Unlimited"))
          : Number((ratio * 100).toFixed(1))+"%"}</b>
      </div>
      {ratio != null && <span className={styles.track} role="meter" aria-label={quota}
        aria-valuemin={0} aria-valuemax={data.limit} aria-valuenow={Math.min(data.quota,data.limit)}>
        <i className={capped ? styles.full : undefined} style={{width: Math.min(100, ratio * 100)+"%"}}/>
      </span>}
      <div className={styles.note}>{total} {size(data.total)} · <span className={styles.exempt}>{t("其中不计配额", "Exempt")} {size(data.total - data.quota)}</span></div>
    </>}
    <details open={platform}>
      <summary>{t("存储构成", "Storage breakdown")}</summary>
      {!rows.length && <div className={styles.note}>{t("暂无存储用量", "No usage yet")}</div>}
      {rows.map(([key,cn,en]) => {
        const pct = data[key] / data.total * 100;
        return <div className={styles.row} key={key}>
          <span>{t(cn,en)}</span>
          <span className={styles.track}><i style={{width:pct+"%"}}/></span>
          <span title={data[key]+" B"}>{size(data[key])}</span>
          <span>{pct < 0.1 ? "<0.1" : Number(pct.toFixed(1))}%</span>
        </div>;
      })}
      <div className={styles.note}>{t("占比按预估总占用计算。会话运行文件和数据库记录不计入配额。项目含项目记忆，不含 .git。",
        "Shares use estimated total. Session files and database records are exempt. Projects include project memory and exclude .git.")}</div>
      <div className={styles.note}>{t("文件", "Files")} {size(data.bytes + data.pi)} · {t("知识库索引", "Knowledge index")} {size(data.indexed)} · {t("数据库记录估算", "Estimated records")} {size(data.records)}</div>
    </details>
  </div>;
}
