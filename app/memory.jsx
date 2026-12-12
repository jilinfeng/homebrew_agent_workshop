"use client";

import { useEffect, useState } from "react";
import { Archive, Brain, ChevronDown, Folder, LockKeyhole, Plus, Search, Settings2, UserRound } from "lucide-react";
import ReactMarkdown from "react-markdown";
import WorkbenchPicker, { WorkbenchPickerField } from "./workbench-picker.jsx";

const endpoint = "/api/capabilities";

function MemorySettings({ api, project, locale, busy, mutate }) {
  const [settings, setSettings] = useState(null);
  const zh = locale === "zh-CN";
  const path = endpoint + "/memory-settings";
  useEffect(() => {
    const controller = new AbortController();
    api(path, { signal: controller.signal }).then(setSettings, () => {
      if (!controller.signal.aborted) setSettings(false);
    });
    return () => controller.abort();
  }, [api]);
  if (settings === false) return <p role="alert">{zh ? "记忆设置加载失败，请重新打开此页。" : "Reopen this page to retry loading memory settings."}</p>;
  if (!settings) return null;
  const update = (patch) => mutate(async () => {
    const data = { ...settings, ...patch };
    if (!data.enabled || !data.models.includes(data.organizer)) data.automatic = false;
    if (!data.automatic) data.semantic = false;
    const result = await api(path, { method: "PATCH", data });
    setSettings(result);
  });
  const toggle = (values, key) => values.includes(key) ? values.filter((i) => i !== key) : [...values, key];
  const organizer = modelName(settings.organizer);
  const allowed = settings.models.includes(settings.organizer);
  const modelCount = settings.models.length;
  const state = !settings.enabled ? (zh ? "已关闭" : "Off")
    : project && settings.excluded.includes(project) ? (zh ? "此项目已停用" : "Off for this project")
    : !modelCount ? (zh ? "尚未授权模型" : "No models authorized")
    : (zh ? `已授权 ${modelCount} 个模型` : `${modelCount} authorized ${modelCount === 1 ? "model" : "models"}`);
  return <details className="memory-settings">
    <summary>
      <Settings2 size={18} /><strong>{zh ? "记忆设置" : "Memory settings"}</strong>
      <span>{state}{settings.enabled && (settings.automatic
        ? (zh ? " · 自动整理已开启" : " · Auto-organize on") : (zh ? " · 自动整理已关闭" : " · Auto-organize off"))}</span>
      <ChevronDown className="memory-chevron" size={16} />
    </summary>
    <div className="memory-options">
      <MemorySwitch title={zh ? "使用记忆" : "Use memories"} checked={settings.enabled} disabled={busy}
        onChange={() => update({ enabled: !settings.enabled })}>
        {zh ? "关闭后停止召回和自动整理，已保存的记忆会保留。" : "Turning this off stops recall and automatic organization. Saved notes are kept."}
      </MemorySwitch>
      {project && <MemorySwitch title={zh ? "在此项目使用记忆" : "Use memories in this project"} checked={!settings.excluded.includes(project)}
        disabled={busy || !settings.enabled} onChange={() => update({ excluded: toggle(settings.excluded, project) })}>
        {zh ? "同时控制此项目中的个人记忆和项目记忆。" : "Applies to both personal and project memories in this project."}
      </MemorySwitch>}
      <div className="memory-access">
        <strong>{zh ? "模型授权" : "Model access"}</strong>
        <p>{zh ? "允许所选模型在聊天和定时任务中接收记忆。此设置适用于所有项目。" : "Selected models can receive memories in chats and scheduled tasks across all projects."}</p>
        <div className="memory-models">
          {Object.keys(settings.destinations).map((model) => <label key={model}>
            <input type="checkbox" disabled={busy || !settings.enabled} checked={settings.models.includes(model)}
              onChange={() => update({ models: toggle(settings.models, model) })} />{modelName(model)}
          </label>)}
        </div>
        <details className="memory-services">
          <summary>{zh ? "查看模型 ID 和服务地址" : "Model IDs and service addresses"}</summary>
          <dl>{Object.entries(settings.destinations).map(([model, { id, origin }]) => <div key={model}>
            <dt>{modelName(model)}</dt><dd>{id}</dd><dd>{origin}</dd>
          </div>)}</dl>
        </details>
      </div>
      <MemorySwitch title={zh ? "后台自动整理" : "Organize automatically"} checked={settings.automatic}
        disabled={busy || !settings.enabled || !allowed} onChange={() => update({ automatic: !settings.automatic })}>
        {!organizer ? (zh ? "管理员尚未配置整理模型。" : "No organizer configured.")
          : !allowed ? (zh ? `请先授权 ${organizer}。` : `Authorize ${organizer} first.`)
          : zh ? `由 ${organizer} 处理开启后的新对话片段，包括与其他模型的对话。`
            : `${organizer} processes new chat excerpts, including conversations with other models.`}
      </MemorySwitch>
      {settings.semanticAvailable && <MemorySwitch title={zh ? "语义整理（试用）" : "Semantic organization (preview)"}
        checked={settings.semantic} disabled={busy || !settings.automatic} onChange={() => update({ semantic: !settings.semantic })}>
        {zh ? `${organizer} 会对比新消息和同一范围的记忆，接收标题、摘要或无摘要的短正文，包括手动添加和锁定的条目。关闭后恢复基础整理。`
          : `${organizer} compares new messages with titles, summaries or short unsummarized text in this scope, including manual and locked notes. Turn off to resume basic filtering.`}
      </MemorySwitch>}
      <p className="memory-footnote">{zh ? "修改设置会清空待整理的内容，不影响已保存的记忆。" : "Changes clear pending work and keep saved memories."}</p>
    </div>
  </details>;
}

function modelName(model) {
  return ({ deepseek: "DeepSeek", glm: "GLM", qwen: "Qwen" })[model] || model;
}

function MemorySwitch({ title, children, ...props }) {
  return <label className="memory-switch">
    <span><strong>{title}</strong><small>{children}</small></span>
    <input type="checkbox" role="switch" aria-label={title} {...props} />
  </label>;
}

export default function Memory({ api, locale, memories, copy, busy, mutate, refresh, projects, project, selectProject }) {
  const [draft, setDraft] = useState(null);
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState(false);
  const choose = (item) => { setDraft(item); setPreview(false); };
  const zh = locale === "zh-CN";
  const [archived, setArchived] = useState(false);
  const [neverLearn, setNeverLearn] = useState(false);
  const scopeName = projects.find((p) => p.id === project)?.name || copy.personal;
  const scopeAction = (data) => mutate(() => refresh(endpoint + "/memory-scope", {
    method: "POST", data: { ...data, projectId: project || null },
  }));
  const stages = zh ? { active: "活跃", long: "长期", archived: "已归档" }
    : { active: "Active", long: "Long-term", archived: "Archived" };
  const isArchived = (item) => item.stage === "archived" || item.expired === true;
  const count = memories.filter(isArchived).length;
  const manage = (item, action) => mutate(() => refresh(endpoint + "/memory/" + item.id, {
    method: "PATCH", data: { action, revision: item.revision, projectId: project || null },
  }));
  const filtered = memories.filter((item) => isArchived(item) === archived).filter((m) => [m.title, m.content, m.summary, copy.kinds[m.kind]].join(" ")
    .toLowerCase().includes(query.trim().toLowerCase()));

  function submit(event) {
    event.preventDefault();
    const data = { ...Object.fromEntries(new FormData(event.currentTarget)),
      projectId: project || null, revision: draft.revision, locked: draft.locked, content: draft.content };
    const id = draft.id;
    void mutate(async () => {
      await refresh(id ? `${endpoint}/memory/${id}` : endpoint + "/memory", { method: id ? "PATCH" : "POST", data });
      setQuery("");
      setDraft(null);
    });
  }
  return <div className="memory-page">
    <div hidden={!!draft}>
      <MemorySettings api={api} project={project} locale={locale} busy={busy} mutate={mutate} />
      <div className="memory-toolbar">
        <WorkbenchPicker label={copy.scope} icon={project ? <Folder size={16} /> : <UserRound size={16} />}
          value={project} disabled={busy} onChange={selectProject}
          options={[{ value: "", label: copy.personal }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]} />
        <label className="memory-search"><Search size={16} /><input type="search" aria-label={copy.search}
          placeholder={copy.search} value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <button type="button" disabled={busy} className="automation-primary memory-add"
          onClick={() => { setArchived(false); choose({ locked: true, content: "" }); }}><Plus size={16} />{copy.addMemory}</button>
      </div>
      <div className="memory-tabs" role="group" aria-label={zh ? "记忆状态" : "Memory status"}>
        <button type="button" aria-pressed={!archived} disabled={busy}
          onClick={() => setArchived(false)}>{zh ? "使用中" : "In use"}<span>{memories.length - count}</span></button>
        <button type="button" aria-pressed={archived} disabled={busy}
          onClick={() => setArchived(true)}>{zh ? "已归档" : "Archived"}<span>{count}</span></button>
      </div>
      {archived && <p className="automation-empty">{zh
        ? "归档后停止召回，保留 90 天。恢复后转为锁定的长期记忆。"
        : "Archived notes are excluded from recall for 90 days, then deleted. Restoring locks them as long-term notes."}</p>}
    </div>
    {draft && <form key={draft.id || "new"} className="automation-form" onSubmit={submit}>
      <strong className="automation-wide">{draft.id ? copy.edit : copy.addMemory} · {scopeName}</strong>
      <small className="automation-wide">{copy.memoryHelp}</small>
      <WorkbenchPickerField label={copy.memoryKind} name="kind" defaultValue={draft.kind || "preference"}
        options={Object.entries(copy.kinds).map(([value, label]) => ({ value, label }))} />
      <label>{copy.memoryTitle}<input name="title" autoFocus required maxLength={100} defaultValue={draft.title} /></label>
      <label className="automation-wide">{copy.summary}<input name="summary" maxLength={160} defaultValue={draft.summary} /></label>
      <label className="automation-wide">{copy.memoryContent} · Markdown
        <textarea rows={7} hidden={preview} value={draft.content}
          onChange={(event) => setDraft({ ...draft, content: event.target.value })} /></label>
      {preview && <div className="automation-wide"><Markdown text={draft.content} /></div>}
      <div className="capability-attachments automation-wide">
        <button type="submit" className="automation-primary" disabled={busy || !draft.content.trim()}>{copy.save}</button>
        <button type="button" className="automation-button" onClick={() => setPreview(!preview)}>{preview ? copy.edit : copy.preview}</button>
        <button type="button" className="automation-button" aria-pressed={draft.locked}
          onClick={() => setDraft({ ...draft, locked: !draft.locked })}>{draft.locked ? copy.locked : copy.unlocked}</button>
        <button type="button" disabled={busy} className="automation-button" onClick={() => setDraft(null)}>{copy.cancel}</button>
      </div>
    </form>}
    {!draft && (filtered.length ? <ul className="memory-list">{filtered.map((memory) => (
      <li key={memory.id}>
        <details className="memory-note">
          <summary>
            <span className="memory-kind">{copy.kinds[memory.kind]}</span>
            <span className="memory-text"><strong>{memory.title}</strong><span>{memory.summary || memory.content}</span></span>
            {memory.locked && <LockKeyhole size={14} aria-label={copy.locked} />}
            <ChevronDown className="memory-chevron" size={16} />
          </summary>
          <div className="memory-body">
            <small>{stages[memory.stage]} · v{memory.revision} · {memory.locked ? copy.locked : copy.unlocked}</small>
            {memory.sourceRun && <small>{zh ? "自动整理" : "Automatically saved"} · {memory.evidence.length}
              {zh ? " 个会话支持" : " supporting sessions"} · {zh ? "最近来源轮次 " : "Latest source turn "}{memory.sourceRun}</small>}
            {memory.deadline && <p>{memory.stage === "archived" ? (zh ? "清理日期" : "Purge date") : (zh ? "预计归档" : "Archive date")}
              {" · "}{new Date(memory.deadline).toLocaleDateString(locale)}</p>}
            {memory.summary && <p>{memory.summary}</p>}
            {!memory.summary && new TextEncoder().encode(memory.content).length > 550 && <small>{locale === "zh-CN"
              ? "正文较长，建议添加短摘要，方便自动召回。仍可按关键词检索全文。"
              : "Add a short summary for recall. The full note remains searchable."}</small>}
            <Markdown text={memory.content} />
            <div className="automation-controls">
              {!archived && <button type="button" disabled={busy} className="automation-button" onClick={() => choose(memory)}>{copy.edit}</button>}
              {memory.canUndo && !archived && <button type="button" disabled={busy} className="automation-button" onClick={() => {
                if (window.confirm(zh ? "撤销最近一次自动纠正，并锁定恢复的内容？" : "Undo the last automatic correction and lock the restored text?")) void manage(memory, "undo");
              }}>{zh ? "撤销自动纠正" : "Undo correction"}</button>}
              <button type="button" disabled={busy || (memory.stage === "archived" && memory.expired)}
                className="automation-button" onClick={() => manage(memory, archived ? "restore" : "archive")}>
                {archived ? (zh ? "恢复" : "Restore") : (zh ? "归档" : "Archive")}</button>
              <button type="button" disabled={busy} className="automation-button" onClick={() => {
                if (window.confirm(copy.confirmDelete + (neverLearn ? (zh ? " 将同时禁止重新学习同一标题。" : " This title will be blocked.") : ""))) void mutate(() => refresh(`${endpoint}/memory/${memory.id}`, {
                  method: "DELETE", data: { revision: memory.revision, neverLearn, projectId: project || null },
                }));
              }}>{copy.remove}</button>
            </div>
          </div>
        </details>
      </li>
    ))}</ul> : <div className="memory-empty">
      {query.trim() ? <Search /> : archived ? <Archive /> : <Brain />}
      <strong>{query.trim() ? copy.noMatches : archived ? (zh ? "暂无归档记忆" : "No archived memories") : copy.noMemory}</strong>
      {query.trim() ? <button type="button" onClick={() => setQuery("")}>{zh ? "清除搜索" : "Clear search"}</button>
        : !archived && <p>{copy.memoryHelp}</p>}
    </div>)}
    <details className="memory-management" hidden={!!draft}>
      <summary>{zh ? "遗忘与清理" : "Forget and clear"} · {scopeName}</summary>
      <label><input type="checkbox" checked={neverLearn} onChange={() => setNeverLearn(!neverLearn)} />
        {zh ? "逐条删除时，禁止重新学习同一标题" : "Block learning the same title when deleting a note"}</label>
      <div className="automation-controls">
        <button type="button" className="automation-button" disabled={busy} onClick={() => {
          const title = window.prompt(zh ? "输入已禁止学习的完整标题" : "Enter the exact blocked title");
          if (title?.trim()) void scopeAction({ action: "allow", title });
        }}>{zh ? "按标题解除禁止" : "Unblock a title"}</button>
        <button type="button" className="automation-button" disabled={busy} onClick={() => {
          if (window.confirm(zh ? `永久清空「${scopeName}」全部 ${memories.length} 条记忆（含归档和历史版本）？此操作无法撤销。`
            : `Permanently clear all ${memories.length} notes, archives and old versions in ${scopeName}? This cannot be undone.`)) {
            void scopeAction({ action: "clear", versions: memories.map((m) => [m.id, m.revision]) });
          }
        }}>{zh ? "清空本范围" : "Clear this scope"}</button>
      </div>
    </details>
  </div>;
}

function Markdown({ text }) {
  return <div className="assistant-content capability-memory">
    <ReactMarkdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}>
      {text}
    </ReactMarkdown>
  </div>;
}
