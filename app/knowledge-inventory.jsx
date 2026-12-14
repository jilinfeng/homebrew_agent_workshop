"use client";
import { useEffect, useState } from "react";

export default function Inventory({ api, root, t, read }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [offset, move] = useState(0);
  const [tick, refresh] = useState(0);
  const labels = {
    hit: t("命中", "Match"),
    miss: t("未命中", "No match"),
    partial: t("部分解析", "Partial"),
    unchecked: t("未检查", "Unchecked"),
    failed: t("失败", "Failed"),
    skipped: t("跳过", "Skipped"),
  };
  useEffect(() => {
    const ctrl = new AbortController();
    let timer;
    const poll = async () => {
      try {
        const result = await api(root + "inspection", { data: { offset }, signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        setData(result);
        setFailed(false);
        if (result?.pending && !result.error) timer = setTimeout(poll, 3000);
      } catch {
        if (!ctrl.signal.aborted) {
          setData(null);
          setFailed(true);
        }
      }
    };
    poll();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [api, root, offset, tick]);
  return (
    <>
      <p>
        {t(
          "逐份检查正文是否包含指定短语，不区分大小写。仅统计已解析文字，不推断图片或比较数值。",
          "Checks every parsed text block for a case-insensitive phrase. Does not infer image contents or compare numbers."
        )}
      </p>
      <form
        className="kb-query kb-row"
        onSubmit={async (e) => {
          e.preventDefault();
          const phrase = new FormData(e.currentTarget).get("phrase");
          try {
            await api(root + "inspect", { data: { phrase } });
            move(0);
            setData(null);
            refresh((n) => n + 1);
          } catch {
            setFailed(true);
          }
        }}
      >
        <input
          required
          name="phrase"
          aria-label={t("原文短语", "Exact phrase")}
          maxLength={160}
          placeholder={t("输入原文短语", "Enter a phrase")}
        />
        <button className="kb-primary">{t("开始盘点", "Check all")}</button>
      </form>
      {failed && <p role="alert">{t("无法读取盘点结果，请重试。", "Could not load the inventory. Try again.")}</p>}
      {data && (
        <>
          <h3>
            {data.phrase} · {data.total} {t("份文件", "files")}
          </h3>
          <p role="status">
            {data.error ||
              (data.pending
                ? t("检查中", "Checking")
                : t("上次检查 ", "Last checked ") + new Date(data.inspected_at).toLocaleString())}
          </p>
          <p>
            {t("索引快照汇总（当前页已复核）", "Indexed totals (current page rechecked)")} · {Object.entries(labels)
              .map(([key, label]) => label + " " + (data.counts[key] ?? 0))
              .join(" · ")}
          </p>
          <div className="kb-row">
            <button disabled={!offset} onClick={() => move(offset - 25)}>
              {t("上一页", "Previous")}
            </button>
            <button onClick={() => refresh((n) => n + 1)}>{t("刷新", "Reload")}</button>
            <button disabled={offset + 25 >= data.total} onClick={() => move(offset + 25)}>
              {t("下一页", "Next")}
            </button>
          </div>
          {data.rows.map((d) => (
            <button className="kb-hit" key={d.document_id} disabled={d.status !== "hit"} onClick={() => read(d)}>
              {d.path} · {labels[d.status]} {d.matches || ""} {d.issue || ""}
            </button>
          ))}
        </>
      )}
    </>
  );
}
