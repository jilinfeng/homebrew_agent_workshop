"use client";
import { useRef, useState } from "react";
import { BookOpen, X } from "lucide-react";
import { locationLabel } from "./knowledge.jsx";

export function KnowledgePicker({
  locale,
  api,
  model,
  projectId,
  temporary,
  busy,
  choice,
  change,
  scheduled = false,
}) {
  const dialog = useRef(null);
  const t = (zh, en) => (locale === "zh-CN" ? zh : en);
  const mode = choice?.mode ?? (temporary || scheduled ? "off" : "auto");
  const [available, setAvailable] = useState([]);
  const [selected, setSelected] = useState([]);
  const [failed, setFailed] = useState(false);
  const labels = { auto: t("自动", "Auto"), only: t("仅指定库", "Libraries only"), off: t("关闭", "Off") };
  const name = t("知识库", "Knowledge");
  const status = mode !== "only"
    ? labels[mode]
    : scheduled
      ? labels.only + " " + choice.ids.length
      : t(`仅 ${choice.ids.length} 个库`, `Only ${choice.ids.length}`);
  const summary = name + " · " + status;
  function apply(value) {
    change(value);
    dialog.current.close();
  }
  async function open() {
    setSelected(choice?.ids ?? []);
    setAvailable([]);
    setFailed(false);
    dialog.current.showModal();
    try {
      const rows = await api("/api/knowledge/scope", { data: { projectId: projectId ?? null, model } });
      setAvailable(rows);
      setSelected((ids) => ids.filter((id) => rows.some((row) => row.id === id)));
    } catch {
      setFailed(true);
    }
  }
  return (
    <>
      <button
        type="button"
        className="automation-button kb-trigger"
        data-mode={mode}
        title={summary}
        aria-haspopup="dialog"
        onClick={open}
        disabled={busy}
        aria-label={t("选择知识库", "Choose libraries") + " · " + status}
      >
        <BookOpen size={15} aria-hidden="true" />
        {scheduled ? (
          summary
        ) : (
          <>
            <span className="kb-name">{name} ·</span>
            <span className="kb-mode">{status}</span>
          </>
        )}
      </button>
      <dialog ref={dialog} className="kb-picker" aria-label={t("选择知识库", "Choose libraries")}>
        <div className="kb-row">
          <strong>{t("选择知识库", "Choose libraries")}</strong>
          <button
            type="button"
            className="icon-button"
            aria-label={t("关闭", "Close")}
            onClick={() => dialog.current.close()}
          >
            <X size={17} />
          </button>
        </div>
        <div className="kb-row">
          {(scheduled ? ["off"] : ["auto", "off"]).map((m) => (
            <button
              className="automation-button"
              type="button"
              aria-pressed={m === mode}
              key={m}
              onClick={() => apply({ mode: m })}
            >
              {labels[m]}
            </button>
          ))}
        </div>
        <p>
          {scheduled
            ? t(
                "任务只读指定库。撤权后任务停止，不自动扩大范围。",
                "Only selected libraries are used. If access changes, the run stops."
              )
            : t(
                "仅显示授权给当前模型和会话的库。指定库时只使用所选原文，本次发送后恢复默认。",
                "Only authorized libraries are shown. Libraries-only applies to this message and uses just the selected sources."
              )}
        </p>
        {failed
          ? t("无法读取范围", "Could not load sources")
          : !available.length
            ? t("暂无可用库，请检查知识库的模型授权和项目绑定。", "Check the library model and project permissions.")
            : available.map((row) => (
                <label key={row.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(row.id)}
                    onChange={(e) =>
                      setSelected(e.target.checked ? [...selected, row.id] : selected.filter((id) => id !== row.id))
                    }
                  />{" "}
                  {row.name} · {row.ready}/{row.total}
                </label>
              ))}
        <button
          type="button"
          className="new-task"
          disabled={
            !selected.length || selected.length > 20 || selected.some((id) => !available.some((s) => s.id === id))
          }
          onClick={() => apply({ mode: "only", ids: selected })}
        >
          {labels.only} ({selected.length})
        </button>
      </dialog>
    </>
  );
}

export function KnowledgeRefs({ run, open, locale }) {
  const t = (zh, en) => (locale === "zh-CN" ? zh : en);
  return (
    <details className="kb-refs" open={run.knowledgeRefs.length <= 3}>
      <summary>
        {t("知识来源", "Knowledge sources")} · {run.knowledgeRefs.filter((b) => b.cited).length} {t("引用", "cited")}{" "}
        / {run.knowledgeRefs.length} {t("已读", "read")}
      </summary>
      <small>
        {t(
          "只核对了本轮读取的片段。查全库请使用「全库盘点」。",
          "Only retrieved excerpts were checked. Use Inventory to check all documents."
        )}
      </small>
      {run.knowledgeRefs.map((ref) => (
        <button type="button" key={ref.id} onClick={() => open({ ...ref, runId: run.id })}>
          [{ref.id}] {ref.path} · {locationLabel(ref.locator, t)} {ref.cited ? "✓" : ""}
        </button>
      ))}
    </details>
  );
}
