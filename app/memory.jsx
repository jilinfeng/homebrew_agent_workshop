"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Archive, Brain, ChevronDown, Clock, Folder, History, LockKeyhole, Plus, Search, Settings2, UserRound } from "lucide-react";
import ReactMarkdown from "react-markdown";
import WorkbenchPicker, { WorkbenchPickerField } from "./workbench-picker.jsx";

const endpoint = "/api/capabilities";

function PolicyEditor({ api, project, locale, busy, mutate }) {
  const [policy, setPolicy] = useState(null);
  const [mode, setMode] = useState("inherit");
  const [text, setText] = useState("");
  const zh = locale === "zh-CN";
  const path = `${endpoint}/memory-policy${project ? `?projectId=${project}` : ""}`;

  const load = useCallback((signal) => {
    return api(path, { signal }).then((data) => {
      setPolicy(data);
      if (project) {
        setMode(data.projectPolicy?.mode ?? "inherit");
        setText(data.projectPolicy?.policyPrompt ?? "");
      } else {
        setText(data.workspacePrompt ?? "");
      }
    }, () => {
      if (!signal?.aborted) setPolicy(false);
    });
  }, [api, path, project]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  if (policy === false) return <p role="alert">{zh ? "整理策略加载失败。" : "Failed to load retention policy."}</p>;
  if (!policy) return null;

  const save = (reset = false) => mutate(async () => {
    const payload = project
      ? { projectId: project, mode: reset ? "inherit" : mode, policyPrompt: reset ? "" : text, version: policy.projectPolicy?.version ?? null, reset }
      : { policyPrompt: reset ? "" : text, version: policy.workspaceVersion ?? null, reset };
    const updated = await api(`${endpoint}/memory-policy`, { method: "PATCH", data: payload });
    setPolicy(updated);
    if (project) {
      setMode(updated.projectPolicy?.mode ?? "inherit");
      setText(updated.projectPolicy?.policyPrompt ?? "");
    } else {
      setText(updated.workspacePrompt ?? "");
    }
  });

  return <details className="memory-settings">
    <summary>
      <Brain size={18} /><strong>{zh ? "整理策略" : "Retention policy"}</strong>
      <span>{project
        ? (mode === "inherit" ? (zh ? "继承工作区默认" : "Inherits workspace default")
          : mode === "append" ? (zh ? "追加项目规则" : "Appends to default")
          : (zh ? "覆盖项目规则" : "Overrides default"))
        : (text.trim() ? (zh ? "已自定义工作区默认策略" : "Custom workspace default") : (zh ? "使用内置默认策略" : "Built-in default"))}</span>
      <ChevronDown className="memory-chevron" size={16} />
    </summary>
    <div className="memory-options">
      <small>{zh
        ? "策略仅描述哪些信息值得长期保留。权限、范围、凭据拦截、证据校验和锁定保护始终由服务端强制执行。"
        : "Policy only describes what is worth keeping. Scope, credentials, evidence, locks and approvals are always enforced by the server."}</small>
      {project && <WorkbenchPicker label={zh ? "项目策略模式" : "Project policy mode"} value={mode} disabled={busy}
        onChange={(next) => setMode(next)}
        options={[
          { value: "inherit", label: zh ? "继承工作区默认" : "Inherit workspace default" },
          { value: "append", label: zh ? "追加本项目规则" : "Append project additions" },
          { value: "override", label: zh ? "仅使用本项目规则" : "Override for this project" },
        ]} />}
      {(!project || mode !== "inherit") && <label className="automation-wide">
        {zh ? "自定义策略说明（最多 2000 字）" : "Custom policy instructions (max 2000 chars)"}
        <textarea rows={5} maxLength={2000} disabled={busy} value={text}
          placeholder={policy.defaultPolicyPrompt} onChange={(e) => setText(e.target.value)} />
      </label>}
      <details className="memory-services">
        <summary>{zh ? "预览当前生效策略" : "Preview effective policy"}</summary>
        <pre style={{ whiteSpace: "pre-wrap", fontSize: "0.85em" }}>{policy.effective}</pre>
      </details>
      <div className="automation-controls">
        <button type="button" className="automation-primary" disabled={busy} onClick={() => save(false)}>{zh ? "保存策略" : "Save policy"}</button>
        <button type="button" className="automation-button" disabled={busy} onClick={() => save(true)}>{zh ? "恢复默认" : "Reset default"}</button>
      </div>
    </div>
  </details>;
}

function MemorySettings({ api, project, locale, busy, mutate }) {
  const [settings, setSettings] = useState(null);
  const [embOpen, setEmbOpen] = useState(false);
  const [embForm, setEmbForm] = useState({ provider: "openai-compatible", baseUrl: "", model: "", dimensions: "1024" });
  const zh = locale === "zh-CN";
  const path = endpoint + "/memory-settings";
  useEffect(() => {
    const controller = new AbortController();
    api(path, { signal: controller.signal }).then((data) => {
      setSettings(data);
      if (data?.embeddingConfig) {
        setEmbForm({
          provider: data.embeddingConfig.provider || "openai-compatible",
          baseUrl: data.embeddingConfig.baseUrl || "",
          model: data.embeddingConfig.model || "",
          dimensions: String(data.embeddingConfig.dimensions || 1024),
        });
      }
    }, () => {
      if (!controller.signal.aborted) setSettings(false);
    });
    return () => controller.abort();
  }, [api]);
  if (settings === false) return <p role="alert">{zh ? "记忆设置加载失败，请重新打开此页。" : "Reopen this page to retry loading memory settings."}</p>;
  if (!settings) return null;
  const update = (patch) => mutate(async () => {
    const data = { ...settings, ...patch };
    if (!data.enabled || !data.models.includes(data.organizer)) data.automatic = false;
    if (!data.automatic) { data.semantic = false; data.multiTurnConsent = false; }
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
      <MemorySwitch title={zh ? "多轮上下文与历史情景（v0.14.0）" : "Multi-turn context & episodes (v0.14.0)"}
        checked={settings.multiTurnConsent} disabled={busy || !settings.automatic}
        onChange={() => update({ multiTurnConsent: !settings.multiTurnConsent })}>
        {zh
          ? `开启后允许向 ${organizer || "整理模型"} 发送清洗后的必要助手选项用于消解指代（如「按第二个方案」），并生成带日期的历史情景摘要。升级默认关闭，需重新确认。`
          : `Allows sending sanitized assistant options to ${organizer || "organizer"} to resolve references (e.g. "pick option 2") and generate dated episode summaries.`}
      </MemorySwitch>
      <div className="memory-access">
        <strong>{zh ? "可选向量检索（Embedding）" : "Optional embedding retrieval"}</strong>
        <p>{settings.embeddingConfig?.enabled
          ? (zh ? `已启用：${settings.embeddingConfig.model}（${settings.embeddingConfig.dimensions} 维）· ${settings.embeddingConfig.baseUrl}`
            : `Enabled: ${settings.embeddingConfig.model} (${settings.embeddingConfig.dimensions}d) · ${settings.embeddingConfig.baseUrl}`)
          : (zh ? "未启用，当前使用纯词法检索。" : "Disabled; using lexical retrieval only.")}</p>
        <div className="automation-controls">
          <button type="button" className="automation-button" disabled={busy} onClick={() => setEmbOpen(!embOpen)}>
            {embOpen ? (zh ? "收起配置" : "Hide") : (zh ? "配置向量端点" : "Configure endpoint")}
          </button>
          {settings.embeddingConfig?.enabled && <button type="button" className="automation-button" disabled={busy}
            onClick={() => update({ embeddingConfig: null })}>
            {zh ? "停用并清除向量" : "Disable & clear vectors"}
          </button>}
        </div>
        {embOpen && <div className="automation-form" style={{ marginTop: 8 }}>
          <label className="automation-wide">{zh ? "兼容 /v1/embeddings 的基础地址" : "OpenAI-compatible base URL"}
            <input value={embForm.baseUrl} onChange={(e) => setEmbForm({ ...embForm, baseUrl: e.target.value })} placeholder="http://127.0.0.1:11434/v1" /></label>
          <label>{zh ? "模型 ID" : "Model ID"}
            <input value={embForm.model} onChange={(e) => setEmbForm({ ...embForm, model: e.target.value })} placeholder="bge-m3" /></label>
          <label>{zh ? "维度" : "Dimensions"}
            <input type="number" min={16} max={4096} value={embForm.dimensions} onChange={(e) => setEmbForm({ ...embForm, dimensions: e.target.value })} /></label>
          <div className="automation-controls automation-wide">
            <button type="button" className="automation-primary" disabled={busy || !embForm.baseUrl.trim() || !embForm.model.trim()}
              onClick={() => update({ embeddingConfig: { ...embForm, dimensions: Number(embForm.dimensions), enabled: true } })}>
              {zh ? "授权并启用" : "Authorize & enable"}
            </button>
          </div>
        </div>}
      </div>
      <p className="memory-footnote">{zh
        ? "仅修改授权开关或项目排除会清空待整理队列；修改整理策略或向量配置不会清空已排队的对话。"
        : "Only consent/exclusion changes clear pending work; policy and embedding updates keep queued items."}</p>
    </div>
  </details>;
}

function RevisionHistory({ api, memory, project, locale, busy, mutate, refresh }) {
  const [revisions, setRevisions] = useState(null);
  const zh = locale === "zh-CN";
  const load = () => {
    const qs = project ? `?projectId=${project}` : "";
    api(`${endpoint}/memory/${memory.id}/revisions${qs}`).then(setRevisions, () => setRevisions([]));
  };
  return <details className="memory-services" onToggle={(e) => { if (e.currentTarget.open && revisions === null) load(); }}>
    <summary><History size={14} /> {zh ? "历史版本" : "Revision history"}</summary>
    {revisions === null ? <small>{zh ? "加载中..." : "Loading..."}</small>
      : !revisions.length ? <small>{zh ? "暂无历史版本" : "No revisions recorded"}</small>
      : <ul>{revisions.map((rev) => <li key={rev.revision}>
        <small>v{rev.revision} · {rev.actor} · {new Date(rev.createdAt).toLocaleString(locale)} · {rev.title || memory.title}</small>
        {rev.revision < memory.revision && <button type="button" className="automation-button" disabled={busy}
          onClick={() => {
            if (window.confirm(zh ? `回滚至 v${rev.revision} 并锁定该条目？` : `Rollback to v${rev.revision} and lock this note?`)) {
              void mutate(() => refresh(`${endpoint}/memory/${memory.id}`, {
                method: "PATCH",
                data: { action: "rollback", revision: memory.revision, targetRevision: rev.revision, projectId: project || null },
              }));
            }
          }}>{zh ? "回滚至此版" : "Rollback"}</button>}
      </li>)}</ul>}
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
  const [tab, setTab] = useState("active"); // active | conflicts | episodes | archived
  const [conflicts, setConflicts] = useState([]);
  const [episodes, setEpisodes] = useState([]);
  const [neverLearn, setNeverLearn] = useState(false);
  const choose = (item) => { setDraft(item); setPreview(false); };
  const zh = locale === "zh-CN";
  const scopeName = projects.find((p) => p.id === project)?.name || copy.personal;

  const loadAux = useCallback(() => {
    const qs = project ? `?projectId=${project}` : "";
    api(`${endpoint}/memory-conflicts${qs}`).then(setConflicts, () => setConflicts([]));
    api(`${endpoint}/memory-episodes${qs}`).then(setEpisodes, () => setEpisodes([]));
  }, [api, project]);

  useEffect(() => {
    loadAux();
  }, [loadAux, memories.length]);

  const scopeAction = (data) => mutate(async () => {
    await refresh(endpoint + "/memory-scope", { method: "POST", data: { ...data, projectId: project || null } });
    loadAux();
  });
  const stages = zh ? { active: "活跃", long: "长期", archived: "已归档" }
    : { active: "Active", long: "Long-term", archived: "Archived" };
  const isArchived = (item) => item.stage === "archived" || item.expired === true;
  const archivedCount = memories.filter(isArchived).length;
  const manage = (item, action) => mutate(() => refresh(endpoint + "/memory/" + item.id, {
    method: "PATCH", data: { action, revision: item.revision, projectId: project || null },
  }));
  const handleResolveConflict = (conflict, decision) => mutate(async () => {
    await api(`${endpoint}/memory-conflicts/${conflict.id}/resolve`, {
      method: "POST",
      data: { decision },
    });
    await refresh(endpoint + "/memory" + (project ? `?projectId=${project}` : ""));
    loadAux();
  });
  const handleDeleteEpisode = (ep) => {
    if (!window.confirm(zh ? "删除此条历史情景？删除后不会重新生成该片段。" : "Delete this historical episode? It will not be regenerated.")) return;
    void mutate(async () => {
      await api(`${endpoint}/memory-episodes/${ep.id}`, { method: "DELETE" });
      loadAux();
    });
  };

  const qLower = query.trim().toLowerCase();
  const filteredMemories = memories.filter((item) => isArchived(item) === (tab === "archived"))
    .filter((m) => [m.title, m.content, m.summary, copy.kinds[m.kind]].join(" ").toLowerCase().includes(qLower));
  const filteredEpisodes = episodes.filter((ep) => [ep.title, ep.summary].join(" ").toLowerCase().includes(qLower));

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
      <PolicyEditor api={api} project={project} locale={locale} busy={busy} mutate={mutate} />
      <div className="memory-toolbar">
        <WorkbenchPicker label={copy.scope} icon={project ? <Folder size={16} /> : <UserRound size={16} />}
          value={project} disabled={busy} onChange={selectProject}
          options={[{ value: "", label: copy.personal }, ...projects.map(({ id, name }) => ({ value: id, label: name }))]} />
        <label className="memory-search"><Search size={16} /><input type="search" aria-label={copy.search}
          placeholder={copy.search} value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <button type="button" disabled={busy} className="automation-primary memory-add"
          onClick={() => { setTab("active"); choose({ locked: true, content: "" }); }}><Plus size={16} />{copy.addMemory}</button>
      </div>
      <div className="memory-tabs" role="group" aria-label={zh ? "记忆状态" : "Memory status"}>
        <button type="button" aria-pressed={tab === "active"} disabled={busy}
          onClick={() => setTab("active")}>{zh ? "使用中" : "In use"}<span>{memories.length - archivedCount}</span></button>
        <button type="button" aria-pressed={tab === "conflicts"} disabled={busy}
          onClick={() => setTab("conflicts")}>{zh ? "待确认冲突" : "Conflicts"}<span>{conflicts.length}</span></button>
        <button type="button" aria-pressed={tab === "episodes"} disabled={busy}
          onClick={() => setTab("episodes")}>{zh ? "历史情景" : "Episodes"}<span>{episodes.length}</span></button>
        <button type="button" aria-pressed={tab === "archived"} disabled={busy}
          onClick={() => setTab("archived")}>{zh ? "已归档" : "Archived"}<span>{archivedCount}</span></button>
      </div>
      {tab === "archived" && <p className="automation-empty">{zh
        ? "归档后停止召回，保留 90 天。恢复后转为锁定的长期记忆。"
        : "Archived notes are excluded from recall for 90 days, then deleted. Restoring locks them as long-term notes."}</p>}
      {tab === "episodes" && <p className="automation-empty">{zh
        ? "按会话片段记录重要决策、原因与待办。默认不自动注入日常任务，仅在历史回顾时按需检索。90 天后自动归档，最长保留 180 天。"
        : "Append-only summaries of key decisions, rationale and open items. Excluded from daily tasks unless recalling history. Archived after 90 days, purged after 180 days."}</p>}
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

    {!draft && tab === "conflicts" && (conflicts.length ? <ul className="memory-list">{conflicts.map((c) => (
      <li key={c.id}>
        <details className="memory-note" open>
          <summary>
            <span className="memory-kind"><AlertTriangle size={14} /></span>
            <span className="memory-text"><strong>{c.proposedTitle}</strong><span>{c.reason || c.proposedContent}</span></span>
            <ChevronDown className="memory-chevron" size={16} />
          </summary>
          <div className="memory-body">
            <small>{zh ? "置信度" : "Confidence"}: {c.confidence} · {new Date(c.createdAt).toLocaleString(locale)}</small>
            <p><strong>{zh ? "新提议：" : "Proposed: "}</strong>{c.proposedContent}</p>
            {c.quote && <small>{zh ? "原文引用：" : "Quote: "}{c.quote}</small>}
            <div className="automation-controls">
              <button type="button" disabled={busy} className="automation-button"
                onClick={() => handleResolveConflict(c, "keep_old")}>{zh ? "保留旧版" : "Keep existing"}</button>
              {c.targetId && <button type="button" disabled={busy || c.targetStage === "archived"} className="automation-primary"
                onClick={() => handleResolveConflict(c, "accept_new")}>{zh ? "采纳新版并锁定" : "Accept & lock"}</button>}
              <button type="button" disabled={busy} className="automation-button"
                onClick={() => handleResolveConflict(c, "split")}>{zh ? "拆分并存" : "Keep both"}</button>
            </div>
          </div>
        </details>
      </li>
    ))}</ul> : <div className="memory-empty"><AlertTriangle /><strong>{zh ? "暂无待确认冲突" : "No pending conflicts"}</strong></div>)}

    {!draft && tab === "episodes" && (filteredEpisodes.length ? <ul className="memory-list">{filteredEpisodes.map((ep) => (
      <li key={ep.id}>
        <details className="memory-note">
          <summary>
            <span className="memory-kind"><Clock size={14} /></span>
            <span className="memory-text"><strong>{ep.title}</strong><span>{ep.summary}</span></span>
            <small>{new Date(ep.occurredAt).toLocaleDateString(locale)}</small>
            <ChevronDown className="memory-chevron" size={16} />
          </summary>
          <div className="memory-body">
            <small>{ep.stage === "archived" ? (zh ? "已归档" : "Archived") : (zh ? "活跃" : "Active")} · {new Date(ep.occurredAt).toLocaleString(locale)}</small>
            <p>{ep.summary}</p>
            {ep.decisions?.length > 0 && <div><strong>{zh ? "决策：" : "Decisions:"}</strong>
              <ul>{ep.decisions.map((d, i) => <li key={i}>{d.text}{d.reason ? ` — ${d.reason}` : ""}</li>)}</ul>
            </div>}
            {ep.openItems?.length > 0 && <div><strong>{zh ? "待办：" : "Open items:"}</strong>
              <ul>{ep.openItems.map((o, i) => <li key={i}>{o.text}</li>)}</ul>
            </div>}
            <div className="automation-controls">
              <a className="automation-button" href={`/?chat=${ep.sessionId}`}>{zh ? "查看原会话" : "Open chat"}</a>
              <button type="button" disabled={busy} className="automation-button" onClick={() => handleDeleteEpisode(ep)}>{copy.remove}</button>
            </div>
          </div>
        </details>
      </li>
    ))}</ul> : <div className="memory-empty"><Clock /><strong>{zh ? "暂无历史情景" : "No historical episodes"}</strong></div>)}

    {!draft && (tab === "active" || tab === "archived") && (filteredMemories.length ? <ul className="memory-list">{filteredMemories.map((memory) => (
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
            <RevisionHistory api={api} memory={memory} project={project} locale={locale} busy={busy} mutate={mutate} refresh={refresh} />
            <div className="automation-controls">
              {tab !== "archived" && <button type="button" disabled={busy} className="automation-button" onClick={() => choose(memory)}>{copy.edit}</button>}
              {memory.canUndo && tab !== "archived" && <button type="button" disabled={busy} className="automation-button" onClick={() => {
                if (window.confirm(zh ? "撤销最近一次自动纠正，并锁定恢复的内容？" : "Undo the last automatic correction and lock the restored text?")) void manage(memory, "undo");
              }}>{zh ? "撤销自动纠正" : "Undo correction"}</button>}
              <button type="button" disabled={busy || (memory.stage === "archived" && memory.expired)}
                className="automation-button" onClick={() => manage(memory, tab === "archived" ? "restore" : "archive")}>
                {tab === "archived" ? (zh ? "恢复" : "Restore") : (zh ? "归档" : "Archive")}</button>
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
      {query.trim() ? <Search /> : tab === "archived" ? <Archive /> : <Brain />}
      <strong>{query.trim() ? copy.noMatches : tab === "archived" ? (zh ? "暂无归档记忆" : "No archived memories") : copy.noMemory}</strong>
      {query.trim() ? <button type="button" onClick={() => setQuery("")}>{zh ? "清除搜索" : "Clear search"}</button>
        : tab !== "archived" && <p>{copy.memoryHelp}</p>}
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
          if (window.confirm(zh ? `永久清空「${scopeName}」全部 ${memories.length} 条记忆（含归档、冲突、情景和历史版本）？此操作无法撤销。`
            : `Permanently clear all ${memories.length} notes, archives, conflicts, episodes and old versions in ${scopeName}? This cannot be undone.`)) {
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
