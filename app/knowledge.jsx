"use client";

import { ImaSettings, ImaPreview } from "./ima.jsx";
import Inventory from "./knowledge-inventory.jsx";
import KnowledgeWiki from "./knowledge-wiki.jsx";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, BookOpen, FileText, Plus, RefreshCw, Search, Settings2, Trash2, X } from "lucide-react";

const base = "/api/knowledge/";
const size = (n) =>
  n < 1024 ? n + " B" : n < 1048576 ? Math.ceil(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
const issue = (key, t) =>
  ({
    fileTooLarge: t("超过 32 MiB", "Over 32 MiB"),
    unsupported: t("格式不支持", "Unsupported format"),
    knowledgeSourceUnavailable: t("版本已变更或来源不可用", "Source changed or unavailable"),
    knowledgeSettingsConflict: t("设置或模型端点已变化，请重新打开设置核对授权。", "Settings or endpoint changed. Reopen settings to review permissions."),
    knowledgeSourceConflict: t("原件已变化，未执行操作。请刷新后核对新版。", "Source changed. Refresh and check the new version before retrying."),
    derivedWiki: t("Wiki 导出文件不重复入库", "Wiki export excluded"),
    convertLegacy: t("请先另存为 DOCX 或 PPTX", "Save as DOCX or PPTX first"),
    partialCoverage: t("部分可读，请核对原件", "Partial coverage, check source"),
    parserLimit: t("超出解析资源限制", "Parser limit exceeded"),
    invalidDocument: t("文件损坏、加密或含不支持的内容", "Damaged, protected or unsupported content"),
    parserUnavailable: t("等待解析器", "Parser unavailable"),
    invalidEncoding: t("编码无效", "Invalid encoding"),
    resourceStorageFull: t("工作区空间不足", "Storage full"),
    emptyDocument: t("无可读取文字", "No readable text"),
    invalidProjectPath: t("路径不支持", "Unsupported path"),
    fileExists: t("同名文件已存在", "File already exists"),
    notFound: t("找不到目录或文件", "Directory or file missing"),
  })[key] ?? key;

export function locationLabel(l, t) {
  if (l.kind === "lines") return t("行 ", "Lines ") + l.start + "–" + l.end;
  if (l.kind === "page") return t("第 " + l.page + " 页", "Page " + l.page);
  if (l.kind === "cell") return t("表 " + l.table + " · 第 " + l.row + " 行", "Table " + l.table + " · Row " + l.row);
  if (l.kind === "paragraph") return t("段落 ", "Paragraph ") + l.paragraph;
  return (
    t("幻灯片 ", "Slide ") +
    l.slide +
    (l.kind === "notes" ? t(" · 备注", " · Notes") : l.object ? t(" · 对象 ", " · Object ") + l.object : "")
  );
}

export function KnowledgeReader({ api, reference, t, back }) {
  const [data, setData] = useState(null);
  const [target, setTarget] = useState(reference);
  useEffect(() => {
    const ctrl = new AbortController();
    setData(null);
    api(base + target.collection_id + (target.runId ? "/citation" : "/read"), { data: target, signal: ctrl.signal })
      .then(setData)
      .catch(() => {
        if (!ctrl.signal.aborted) setData({ error: true });
      });
    return () => ctrl.abort();
  }, [target, api]);
  return (
    <section className="kb-reader">
      <button onClick={back}>
        <ArrowLeft size={15} />
        {t("返回", "Back")}
      </button>
      {!data ? (
        <p>…</p>
      ) : data.error ? (
        <p role="alert">{issue("knowledgeSourceUnavailable", t)}</p>
      ) : (
        <>
          <h2>{data.path}</h2>
          <small>
            {data.commit && "main · " + data.commit.slice(0, 8) + " · "}SHA-256 {data.sha256.slice(0, 12)}
          </small>
          {data.issue && (
            <p role="status">
              {issue(data.issue, t)} {t("缺失页", "Missing pages")} {data.coverage.missing?.join(", ")} ·{" "}
              {t("需核对", "Check")} {data.coverage.uncertain?.join(", ")}
            </p>
          )}
          {!!data.coverage.ocr?.length && (
            <p>
              {t("本地 OCR，请核对原图。页序 ", "Local OCR, verify against the image. Pages ")}
              {data.coverage.ocr.join(", ")}
            </p>
          )}
          {data.jpeg && (
            <details open>
              <summary>{t("查看页图", "Page preview")}</summary>
              <img className="kb-page" alt={data.path} src={"data:image/jpeg;base64," + data.jpeg} />
            </details>
          )}
          {!reference.runId && (
            <div className="kb-row">
              {[-1, 1].map((delta) => (
                <button
                  key={delta}
                  disabled={!data.blocks.some((b) => b.ordinal === data.ordinal + delta)}
                  onClick={() => setTarget({ ...reference, ordinal: data.ordinal + delta })}
                >
                  {delta < 0 ? t("上一段", "Previous") : t("下一段", "Next")}
                </button>
              ))}
            </div>
          )}
          {data.blocks.map((b) => (
            <article key={b.ordinal} className={b.ordinal === data.ordinal ? "kb-focus" : ""}>
              <small>
                {b.heading} · {locationLabel(b.locator, t)}
              </small>
              <pre>{b.body}</pre>
            </article>
          ))}
        </>
      )}
    </section>
  );
}

function Create({ api, projects, t, select, reload }) {
  const [files, setFiles] = useState(null);
  const [scope, setScope] = useState("");
  const [choices, setChoices] = useState([]);
  useEffect(() => {
    const controller = new AbortController();
    api(base + "preview", { data: { projectId: scope || null }, signal: controller.signal })
      .then((entries) => {
        const dirs = new Set();
        for (const { path } of entries) {
          const parts = path.split("/");
          for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
        }
        if (!controller.signal.aborted) setChoices([...dirs]);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [api, scope]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  async function submit(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    data.projectId ||= null;
    setPending(true);
    setError("");
    try {
      if (event.nativeEvent.submitter?.name === "preview")
        setFiles(!data.projectId && !data.directory ? [] : await api(base + "preview", { data }));
      else {
        const row = await api(base + "create", { data });
        await reload();
        select(row.id);
      }
    } catch (e) {
      setError(issue(e.message, t));
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="kb-create" onSubmit={submit} onChange={() => setFiles(null)}>
      <h2>{t("新建知识库", "Create a library")}</h2>
      <label>
        {t("名称", "Name")}
        <input required name="name" maxLength={100} placeholder={t("例如 客户运营", "Customer operations")} />
      </label>
      <label>
        {t("资料来源", "Source")}
        <select
          name="projectId"
          onChange={(e) => {
            setScope(e.target.value);
            setChoices([]);
          }}
        >
          <option value="">{t("个人资料目录", "Personal documents")}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.git ? " · main" : ""}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("相对目录", "Relative folder")}
        <input
          key={scope}
          name="directory"
          list="kb-directories"
          placeholder={t("例 运营/制度", "e.g. team/policies")}
        />
      </label>
      <datalist id="kb-directories">
        {choices.map((dir) => (
          <option key={dir} value={dir} />
        ))}
      </datalist>
      <small>
        {t(
          "留空时创建个人专属目录，或使用整个项目。Git 项目只收录 main 的已提交文件。",
          "Leave blank for a private folder or the entire project. Git projects use committed files on main."
        )}
      </small>
      <div className="kb-row">
        <button disabled={pending} name="preview">
          {t("预览目录", "Check folder")}
        </button>
        <button disabled={pending} className="kb-primary">
          {t("建立索引", "Create index")}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {files && (
        <div>
          <strong>
            {files.length} {t("份文件", "files")}
          </strong>
          {files.map((f) => (
            <div key={f.path}>
              {f.path} · {size(f.size)} {issue(f.issue, t)}
            </div>
          ))}
        </div>
      )}
    </form>
  );
}

function Library({ item, projects, api, t, reload, select }) {
  const id = item.id;
  const root = base + id + "/";
  const [page, setPage] = useState(null);
  const [position, setPosition] = useState(null);
  const cursor = position?.generation === item.generation ? position?.offset ?? 0 : 0;
  const setCursor = (offset) => setPosition({ generation: item.generation, offset });
  const [retry, setRetry] = useState(0);
  const files = page?.items ?? [];
  const [old, setOld] = useState([]);
  const [results, setResults] = useState(null);
  const [reader, setReader] = useState(null);
  const [audit, setAudit] = useState(false);
  const [wiki, setWiki] = useState(false);
  // Keep the displayed permissions and version together while the list polls.
  const [settings, setSettings] = useState(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    setPage(null);
    api(root + "documents?cursor=" + cursor, { signal: ctrl.signal })
      .then((result) => {
        if (ctrl.signal.aborted) return;
        if (cursor && !result.items.length) setCursor(0);
        else setPage(result);
      })
      .catch(() => { if (!ctrl.signal.aborted) setPage({ failed: true }); });
    return () => ctrl.abort();
  }, [api, root, item.generation, item.enabled, cursor, retry]);
  useEffect(() => {
    if (!item.project_id)
      api("/api/workbench/files")
        .then((rows) => setOld(rows.filter((n) => /\.(md|docx?|pdf|pptx?)$/i.test(n))))
        .catch(() => {});
  }, [api, item.project_id]);
  async function perform(task) {
    setBusy(true);
    setStatus("");
    try {
      await task();
      await reload();
    } catch (e) {
      setStatus(issue(e.message, t));
      if (e.message === "knowledgeSettingsConflict") {
        setSettings(null);
        await reload();
      }
    } finally {
      setBusy(false);
    }
  }
  const action = (name, data = {}) => api(root + name, { data });
  function upload(event) {
    const batch = [...event.target.files];
    event.target.value = "";
    perform(async () => {
      const failed = [];
      for (const [n, file] of batch.entries()) {
        const path = file.webkitRelativePath || file.name;
        setStatus(n + 1 + "/" + batch.length + " · " + path);
        const url = root + "upload?path=" + encodeURIComponent(path);
        const options = { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } };
        try {
          if (file.size > 32 * 1024 ** 2) throw new Error("fileTooLarge");
          try {
            await api(url, options);
          } catch (e) {
            if (e.message !== "fileExists") throw e;
            const target = await action("replacement-target", { path });
            const detail = size(target.size) + " · " + new Date(target.modified).toLocaleString();
            if (!confirm(t("确认替换 ", "Replace ") + path + "?\n" + detail)) throw e;
            await api(url + "&replace=" + target.token, options);
          }
        } catch (e) {
          failed.push(path + " · " + issue(e.message, t));
        }
      }
      setResults(null);
      setStatus(failed.join("\n"));
    });
  }
  if (reader) return <KnowledgeReader api={api} reference={reader} t={t} back={() => setReader(null)} />;
  const pending = item.enabled && (item.pending || item.running);
  return (
    <>
      <div className="kb-row">
        <h2>{item.name}</h2>
        <button
          disabled={!item.enabled}
          aria-pressed={audit}
          onClick={() => {
            setAudit(!audit);
            setWiki(false);
            setSettings(null);
          }}
        >
          {audit ? t("原文", "Sources") : t("全库盘点", "Inventory")}
        </button>
        <button disabled={busy || !item.enabled} onClick={() => perform(() => action("sync"))}>
          <RefreshCw size={14} />
          {t("重新扫描", "Rescan")}
        </button>
        <button
          aria-pressed={wiki}
          disabled={!item.enabled}
          onClick={() => {
            setAudit(false);
            setWiki(!wiki);
            setSettings(null);
          }}
        >
          {wiki ? t("原文", "Sources") : "Wiki"}
        </button>
        <button
          onClick={() => {
            setWiki(false);
            setAudit(false);
            setSettings(settings ? null : item);
          }}
        >
          <Settings2 size={15} />
          {t("设置", "Settings")}
        </button>
      </div>
      <small>
        {projects.find((p) => p.id === item.project_id)?.name ?? t("个人", "Personal")} / {item.directory || "/"} ·{" "}
        {item.enabled
          ? pending
            ? t("索引中 ", "Indexing ") + item.processed + "/" + item.total
            : t("已就绪 ", "Ready ") + item.ready + "/" + item.total
          : t("已停用", "Disabled")}
      </small>
      {pending && <progress value={item.processed} max={item.total || 1} />}
      <div role="status">{status || issue(item.error, t)}</div>
      {audit && item.enabled ? (
        <Inventory {...{ api, root, t }} read={setReader} />
      ) : wiki && item.enabled ? (
        <KnowledgeWiki {...{ api, root, t }} read={setReader} />
      ) : settings ? (
        <form
          className="kb-create"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            perform(async () => {
              await action("settings", {
                settingsVersion: settings.settingsVersion,
                name: data.get("name"),
                enabled: data.has("enabled"),
                models: data.getAll("model"),
                endpoints: Object.fromEntries(data.getAll("model").map((m) => [m, settings.destinations[m].hash])),
                bindings: data.getAll("project"),
              });
              setSettings(null);
              setResults(null);
            });
          }}
        >
          <label>
            {t("名称", "Name")}
            <input name="name" required maxLength={100} defaultValue={settings.name} />
          </label>
          <label>
            <input name="enabled" type="checkbox" defaultChecked={settings.enabled} />{" "}
            {t("允许索引和检索", "Enable indexing and search")}
          </label>
          <fieldset>
            <legend>{t("允许发送原文的聊天模型", "Models allowed to receive excerpts")}</legend>
            {["qwen", "glm", "deepseek"].map((m) => (
              <label key={m}>
                <input
                  type="checkbox"
                  name="model"
                  defaultChecked={settings.models.includes(m) && settings.endpoints[m] === settings.destinations[m].hash}
                  value={m}
                />{" "}
                {settings.destinations[m].model} · {settings.destinations[m].origin}
              </label>
            ))}
          </fieldset>
          {!item.project_id && projects.length > 0 && (
            <fieldset>
              <legend>{t("允许使用此库的项目", "Allowed projects")}</legend>
              {projects.map((p) => (
                <label key={p.id}>
                  <input type="checkbox" name="project" value={p.id} defaultChecked={settings.bindings.includes(p.id)} />{" "}
                  {p.name}
                </label>
              ))}
            </fieldset>
          )}
          <div className="kb-row">
            <button className="kb-primary" disabled={busy}>
              {t("保存", "Save")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    t(
                      "移除索引与派生内容？原件将保留。",
                      "Remove the index and derived data? Source files will remain."
                    )
                  )
                )
                  perform(async () => {
                    await action("remove");
                    select(null);
                  });
              }}
            >
              {t("移除知识库", "Remove library")}
            </button>
          </div>
        </form>
      ) : (
        item.enabled && (
          <>
            <form
              className="kb-row kb-query"
              onSubmit={(event) => {
                event.preventDefault();
                const query = new FormData(event.currentTarget).get("query");
                perform(async () => setResults(await action("search", { query })));
              }}
            >
              <input
                required
                name="query"
                aria-label={t("搜索原文", "Search sources")}
                placeholder={t("搜索标题、章节或原文…", "Search titles, sections or text…")}
              />
              <button className="kb-primary" disabled={busy}>
                <Search size={16} />
                {t("搜索", "Search")}
              </button>
            </form>
            {results ? (
              <>
                <button onClick={() => setResults(null)}>{t("全部文件", "All files")}</button>
                <p>
                  {results.hits.length} {t("条命中", "matches")} · {results.stale} {t("份已变更", "changed")}
                </p>
                {results.hits.map((r) => (
                  <button className="kb-hit" key={r.document_id + r.ordinal} onClick={() => setReader(r)}>
                    <strong>
                      {r.title} · {locationLabel(r.locator, t)}
                    </strong>
                    <small>
                      {r.path} / {r.heading}
                    </small>
                    {r.snippet}
                  </button>
                ))}
              </>
            ) : (
              <>
                {!item.project_id && (
                  <div className="kb-row">
                    {["file", "folder"].map((kind) => (
                      <label key={kind} className="kb-upload">
                        {kind === "file" ? t("批量上传", "Upload files") : t("上传目录", "Upload folder")}
                        <input
                          type="file"
                          multiple
                          disabled={busy}
                          {...(kind === "folder" ? { webkitdirectory: "" } : {})}
                          onChange={upload}
                        />
                      </label>
                    ))}
                    {old.length > 0 && (
                      <select
                        value=""
                        disabled={busy}
                        aria-label={t("导入已有文件", "Import existing file")}
                        onChange={(e) => {
                          const name = e.target.value;
                          if (name) perform(() => action("import", { name }));
                        }}
                      >
                        <option value="">{t("从文件区导入", "Import existing file")}</option>
                        {old.map((n) => (
                          <option key={n}>{n}</option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
                {(cursor > 0 || page?.next != null) && (
                  <div className="kb-row kb-pager">
                    <button disabled={!cursor} onClick={() => setCursor(Math.max(0, cursor - 50))}>
                      {t("上一页", "Previous")}
                    </button>
                    <span>{Math.floor(cursor / 50) + 1}</span>
                    <button disabled={page?.next == null} onClick={() => setCursor(page.next)}>
                      {t("下一页", "Next")}
                    </button>
                  </div>
                )}
                <section className="kb-files">
                  {!page ? <p>{t("正在读取…", "Loading…")}</p> : page.failed ?
                    <button onClick={() => setRetry((n) => n + 1)}>{t("读取失败，重试", "Load failed, retry")}</button>
                    : !files.length && <p>{t("暂无已收录文件", "No indexed files yet")}</p>}
                  {files.map((d) => (
                    <div className="kb-row" key={d.id}>
                      <button
                        disabled={!(d.state === "ready" || d.state === "partial")}
                        onClick={() =>
                          setReader({ collection_id: id, document_id: d.id, revision_id: d.revision_id, ordinal: 0 })
                        }
                      >
                        <FileText size={16} />
                        <span>{d.path}</span>
                      </button>
                      <small>
                        {size(d.size)} · {issue(d.issue, t) || t("就绪", "Ready")}
                      </small>
                      {!item.project_id && (
                        <button
                          disabled={busy || !d.sourceToken}
                          aria-label={t("删除原件 ", "Delete source ") + d.path}
                          onClick={() => {
                            if (confirm(t("永久删除原件？", "Delete this source permanently?") + " " + d.path))
                              perform(() => action("delete-file", {
                                path: d.path.slice(item.directory.length + 1), sourceToken: d.sourceToken,
                              }));
                          }}
                        >
                          <Trash2 size={15} />
                        </button>
                      )}
                    </div>
                  ))}
                </section>
              </>
            )}
          </>
        )
      )}
    </>
  );
}

export default function Knowledge({ api, locale, projects, onClose, initial }) {
  const t = (zh, en) => (locale === "zh-CN" ? zh : en);
  const dialog = useRef(null);
  const [list, setList] = useState([]);
  const [id, select] = useState(initial?.collection_id);
  const [error, setError] = useState(false);
  const [reference, setReference] = useState(initial);
  const [ima,setIma]=useState(null);
  useEffect(()=>{
    api(base+"ima/connection",{data:{}}).then(setIma).catch(()=>{});
  },[id]);
  const item = list.find((row) => row.id === id);
  async function reload() {
    try {
      const rows = await api(base + "list");
      setList(rows);
      select((prev) => (prev === undefined ? (rows[0]?.id ?? null) : prev));
      setError(false);
    } catch {
      setError(true);
    }
  }
  useEffect(() => {
    dialog.current.showModal();
    reload();
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, []);
  return (
    <dialog ref={dialog} className="kb" onCancel={onClose} aria-label={t("知识库", "Knowledge")}>
      <header className="kb-row">
        <BookOpen size={21} />
        <strong>{t("知识库", "Knowledge")}</strong>
        <button aria-label={t("关闭", "Close")} onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className="kb-grid">
        <nav>
          <button
            onClick={() => {
              select(null);
              setReference(null);
            }}
          >
            <Plus size={16} />
            {t("新建库", "New library")}
          </button>
          {(ima?.enabled||ima?.revision)&&<button aria-current={id==="ima"} onClick={()=>{select("ima");setReference(null)}}>腾讯 ima</button>}
          {list.map((c) => (
            <button
              aria-current={id === c.id}
              key={c.id}
              onClick={() => {
                select(c.id);
                setReference(null);
              }}
            >
              {c.name}
            </button>
          ))}
        </nav>
        <div className="kb-body" key={id}>
          {reference?.ima ? <ImaPreview api={api} reference={reference} t={t}/> :
          id==="ima" && ima ? <ImaSettings api={api} t={t} initial={ima}/> :
          error ? (
            <p role="alert">{t("读取失败", "Load failed")}</p>
          ) : reference ? (
            <KnowledgeReader reference={reference} api={api} t={t} back={() => setReference(null)} />
          ) : item ? (
            <Library {...{ item, api, projects, t, reload, select }} />
          ) : (
            id !== undefined && <Create {...{ api, projects, t, reload, select }} />
          )}
        </div>
      </div>
    </dialog>
  );
}
