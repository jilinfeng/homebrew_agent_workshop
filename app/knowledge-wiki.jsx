"use client";
import { useEffect, useState } from "react";

function exportPage(page) {
  const { title, aliases, facts } = page.content;
  const body = [
    "<!-- W7-derived -->",
    "# " + title,
    "",
    aliases.join(" · "),
    ...facts.flatMap((f) => {
      const path = page.docs.find((d) => d.document_id === f.ref.document_id)?.path;
      return ["", f.summary, "> " + f.quote, "", path + " · " + f.ref.revision_id + " #" + f.ref.ordinal];
    }),
    "",
    page.note ?? "",
  ].join("\n");
  const url = URL.createObjectURL(new Blob([body], { type: "text/markdown" }));
  const a = document.createElement("a");
  a.download = "wiki-" + page.version + ".md";
  a.href = url;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export default function KnowledgeWiki({ api, root, t, read }) {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const url = root + "wiki";
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const data = await api(url, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setInfo(data);
        if (data.state?.enabled) timer = setTimeout(load, 6000);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }
    load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, url, reload]);
  async function act(op, values = {}) {
    setBusy(true);
    setError(false);
    try {
      await api(url, { data: { op, ...values } });
      setReload((n) => n + 1);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const state = info?.state;
  return (
    <section className="kb-wiki">
      {error && (
        <p role="alert">
          {t("请核对权限、模型配置和页面版本，再重试。", "Check permissions, model settings and page version.")}
        </p>
      )}
      {!info ? (
        "…"
      ) : (
        <>
          <h3>{t("知识导航", "Navigation")} · Wiki</h3>
          <p>
            {info.pages.length}/{info.total} {t("主题", "topics")} · {t("待处理文件 ", "Pending documents ")}
            {info.documents}
            {" · "}
            {t("本月用量 ", "Monthly usage ")}
            {state?.tokens ?? 0} tokens
          </p>
          <p role="status">
            {state?.running
              ? t("生成中", "Building")
              : state?.enabled
                ? t("已开启", "Enabled")
                : t("已暂停", "Paused")}
            {state?.error && " · " + state.error}{" "}
            {state?.last_success &&
              t(" · 上次成功 ", " · Last success ") + new Date(state.last_success).toLocaleString()}
            {state?.oldest && t(" · 最早待办 ", " · Oldest pending ") + new Date(state.oldest).toLocaleString()}
          </p>
          {state?.audit && (
            <small>
              {t("周检异常文件 ", "Weekly check, document issues ")}
              {state.audit.issues} · {t("重复标题 ", "Duplicate titles ")}
              {state.audit.duplicates}
            </small>
          )}
          {state?.enabled && (
            <div className="kb-row">
              <button disabled={busy} onClick={() => act("pause")}>
                {t("暂停", "Pause")}
              </button>
              <button disabled={busy || state.running || state.uncertain} onClick={() => act("refresh")}>
                {t("立即刷新", "Refresh now")}
              </button>
              {state.error === "unknown" && (
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      confirm(
                        t(
                          "上次发送结果不明，已按上限计费。已核对并同意重新发送？",
                          "Last request status unknown. Retry with a new charge?"
                        )
                      )
                    )
                      act("ack");
                  }}
                >
                  {t("核对并重试", "Review and retry")}
                </button>
              )}
            </div>
          )}
          {!info.available ? (
            t("后台已停用", "Disabled by server")
          ) : !info.models.length ? (
            t("请先绑定模型", "Connect a model first")
          ) : (
            <details open={!state}>
              <summary>{t("后台授权与时间", "Background permissions and schedule")}</summary>
              <form
                className="kb-create"
                key={state?.endpoint}
                onSubmit={(e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget),
                    model = data.get("model");
                  act("enable", {
                    model,
                    endpoint: info.models.find((m) => m.id === model).endpoint,
                    assist: data.has("assist"),
                    zone: data.get("zone"),
                  });
                }}
              >
                <p>
                  {t(
                    "每天 02:00 增量整理。每批最多 5 份文件，发送标题和节选，例如「退件协议 · 冷链件免收 3 次」。不发送图片和人工批注。",
                    "Daily at 02:00. Sends titles and excerpts from up to five documents, without images or annotations."
                  )}
                </p>
                <p>
                  {t("待处理批次上限估算 ", "Estimated upper bound ")}
                  {info.remaining * 10000} tokens ·{" "}
                  {t("首次 10 万，后续 24 小时 2 万，每月 30 万。", "100k initial, then 20k per day, 300k monthly.")}
                </p>
                <label>
                  {t("整理模型", "Model")}
                  <select name="model" defaultValue={state?.model ?? "glm"}>
                    {info.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.model} · {m.origin}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t("时区", "Time zone")}
                  <input name="zone" required defaultValue={state?.zone ?? "Asia/Shanghai"} />
                </label>
                {info.canAssist && (
                  <label>
                    <input type="checkbox" name="assist" defaultChecked={!!state?.assist} />
                    {t(
                      "允许授权的聊天模型使用主题与别名补查",
                      "Allow authorized chat models to use navigation hints"
                    )}
                  </label>
                )}
                <button className="kb-primary" disabled={busy || state?.running}>
                  {t("授权并开启整理", "Authorize and enable")}
                </button>
              </form>
            </details>
          )}
          {info.detached.length > 0 && <details>
            <summary>{t("待核对的历史批注", "Annotations to review")} · {info.detached.length}</summary>
            <p>{t("原分组已变化或来源无法核实。请将需要保留的内容复制到对应主题，再移除旧记录。",
              "The sources changed or could not be verified. Copy any notes you need to a current topic before removal.")}</p>
            {info.detached.map((item) => <article key={item.annotation_id}>
              <p>{item.note}</p>
              <small>{t("屏蔽别名", "Blocked aliases")} · {item.blocked.join(", ")}</small>
              <button disabled={busy} onClick={() => {
                if (confirm(t("永久移除此条历史批注与别名？", "Permanently remove this annotation and aliases?")))
                  act("dismiss", { annotationId: item.annotation_id });
              }}>{t("移除历史批注", "Remove annotation")}</button>
            </article>)}
          </details>}
          {info.pages.map((page) => (
            <details key={page.version}>
              <summary>
                {page.content.title} · {t("导航摘要", "Navigation summary")}
              </summary>
              <small>
                {page.content.aliases.join(" · ")} · {page.model} · {new Date(page.updated_at).toLocaleString()}
              </small>
              {page.content.facts.map((f, i) => (
                <article key={i}>
                  <p>{f.summary}</p>
                  <button className="kb-hit" onClick={() => read(f.ref)}>
                    「{f.quote}」 · {page.docs.find((d) => d.document_id === f.ref.document_id)?.path}
                  </button>
                </article>
              ))}
              <form
                className="kb-create"
                onSubmit={(e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget);
                  act("correct", {
                    topic: page.topic,
                    version: page.version,
                    note: data.get("note"),
                    blocked: data
                      .get("blocked")
                      .split(/[,，]/)
                      .map((a) => a.trim())
                      .filter(Boolean),
                  });
                }}
              >
                <label>
                  {t("人工批注", "Annotation")}
                  <textarea name="note" maxLength={2000} defaultValue={page.note ?? ""} />
                </label>
                <label>
                  {t("屏蔽别名，用逗号分隔", "Blocked aliases, comma separated")}
                  <input name="blocked" defaultValue={page.blocked?.join(", ")} />
                </label>
                <div className="kb-row">
                  <button disabled={busy}>{t("保存纠错", "Save corrections")}</button>
                  <button type="button" onClick={() => exportPage(page)}>
                    {t("导出 Markdown", "Export Markdown")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => act("withdraw", { topic: page.topic, version: page.version })}
                  >
                    {t("撤回并重建", "Withdraw and rebuild")}
                  </button>
                </div>
              </form>
            </details>
          ))}
        </>
      )}
    </section>
  );
}
