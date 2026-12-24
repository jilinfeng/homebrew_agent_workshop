"use client";

import SkillMarket from "./skill-market.jsx";
import Connectors from "./connectors.jsx";
import Memory from "./memory.jsx";
import { useEffect, useState } from "react";
import { capabilityCopy } from "./capability-copy.js";
import { WorkbenchPickerField } from "./workbench-picker.jsx";

const endpoint = "/api/capabilities";

export function skillOptions(skills, copy) {
  return [{ value: "", label: copy.automatic }, ...skills.filter(({ enabled }) => enabled).map(({ id, name, version }) =>
    ({ value: id, label: `${name} · ${version}` }))];
}

async function encodeAttachments(files, directory) {
  if (files.length > 16 || files.some(({ size }) => size > 64000) ||
      files.reduce((sum, { size }) => sum + size, 0) > 256000) throw new Error("invalidSkill");
  return Promise.all(files.map((file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ path: `${directory}/${file.name}`, data: reader.result.split(",")[1] });
    reader.onerror = () => reject(new Error("invalidSkill"));
    reader.readAsDataURL(file);
  })));
}

function SkillUse({ skill, copy, busy, refresh, mutate }) {
  function save(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const data = {
      automatic: form.has("automatic"), textSummary: form.has("textSummary"),
      keywords: form.get("keywords").split(/[,，]/u).map(value => value.trim()).filter(Boolean),
    };
    void mutate(() => refresh(endpoint + "/skills/" + skill.id + "/use", { method: "PATCH", data }));
  }
  return <details className="skill-use">
    <summary>{copy.skillUse}</summary>
    <form onSubmit={save}>
      <label><input type="checkbox" name="automatic" disabled={skill.manualLocked} defaultChecked={!skill.manualOnly} />
        {skill.manualLocked ? copy.manualOnly : copy.matchByName}</label>
      <label>{copy.keywords}<input type="text" name="keywords" maxLength={620} defaultValue={skill.keywords.join(", ")} /></label>
      <label><input type="checkbox" name="textSummary" defaultChecked={skill.textSummary} />{copy.allowSummary}</label>
      <small>{copy.summaryLimit}</small>
      <button className="automation-button" disabled={busy}>{copy.save}</button>
    </form>
  </details>;
}

function Skills({ api, skills, copy, busy, mutate, refresh }) {
  const [importing, setImporting] = useState(false);

  function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void mutate(async () => {
      const skillFile = form.get("markdown");
      if (!skillFile?.size || skillFile.size > 24000) throw new Error("invalidSkill");
      const files = form.getAll("files").filter(({ name }) => name);
      const data = {
        markdown: await skillFile.text(),
        version: form.get("version").trim(),
        keywords: form.get("keywords").split(/[,，]/u).map((value) => value.trim()).filter(Boolean),
        attachments: await encodeAttachments(files, form.get("directory")),
      };
      await refresh(endpoint + "/skills", { data });
      setImporting(false);
    });
  }

  return <SkillMarket {...{ skills, api, copy, busy, mutate, refresh }}>{show => <>
    <div className="automation-heading capability-subheading">
      <h2>{copy.versions}</h2>
      <button type="button" className="automation-primary" onClick={() => setImporting(!importing)}>
        {importing ? copy.cancel : copy.import}
      </button>
    </div>
    {importing && <form className="automation-form" onSubmit={submit}>
      <label>{copy.skillFile}<input name="markdown" type="file" accept=".md,text/markdown,text/plain" required /></label>
      <label>{copy.version}<input name="version" required maxLength={40} placeholder="1.0.0" /></label>
      <label className="automation-wide">{copy.keywords}<input name="keywords" maxLength={620} /></label>
      <label>{copy.attachments}<input name="files" type="file" multiple /></label>
      <WorkbenchPickerField label={copy.directory} name="directory"
        options={["references", "assets", "scripts"].map((directory) => ({ value: directory, label: directory }))} />
      <button type="submit" className="automation-primary" disabled={busy}>{copy.save}</button>
    </form>}
    {skills.length ? <ul className="automation-list capability-skills">{skills.map((skill) => (
      <li key={skill.id} className="automation-card">
        <div className="automation-row">
          <div>
            <h2>{skill.name} · {skill.version}</h2>
            <p>{skill.description}</p>
            <p>{skill.enabled ? copy.enabled : copy.disabled}
              {skill.manualOnly ? ` · ${copy.manualOnly}` : skill.keywords.length ? ` · ${skill.keywords.join(" · ")}` : ""}
            </p>
          </div>
          <button type="button" className="automation-button" disabled={busy} onClick={() => mutate(() =>
            refresh(`${endpoint}/skills/${skill.name}`, { method: "PATCH", data: { enabled: !skill.enabled } })
          )}>{skill.enabled ? copy.disable : copy.enable}</button>
        </div>
        <SkillUse {...{ skill, copy, busy, refresh, mutate }} />
        {skill.hubSlug && <p>SkillHub · {skill.hubSlug}</p>}
        {skill.hubSlug && skills.find(item => item.hubSlug === skill.hubSlug).id === skill.id &&
          <div className="hub-actions">
            <button className="automation-button" disabled={busy} onClick={() => show(skill.hubSlug)}>{copy.checkHub}</button>
            <button className="automation-button" disabled={busy} onClick={() => {
              if (window.confirm(copy.uninstallNotice)) void mutate(() => refresh(endpoint + "/skills/" + skill.name, { method: "DELETE" }));
            }}>{copy.uninstall}</button>
          </div>}
        {skill.attachments.length > 0 && <div className="capability-attachments">
          {skill.attachments.map((path) => <a className="automation-button" key={path} download
            href={`${endpoint}/skills/${skill.id}/attachment?path=${encodeURIComponent(path)}`}>{path}</a>)}
        </div>}
      </li>
    ))}</ul> : <p className="automation-empty">{copy.noSkills}</p>}
  </>}</SkillMarket>;
}

export default function Capabilities({ api, locale, capabilities, reload, onUse, projects = [] }) {
  const copy = capabilityCopy[locale];
  const [tab, setTab] = useState("skills");
  const [project, setProject] = useState("");
  const memoryPath = project ? `memory?projectId=${project}` : "memory";
  const [memories, setMemories] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (tab !== "memory") return;
    const controller = new AbortController();
    api(`${endpoint}/${memoryPath}`, { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return;
      setMemories(data);
    }, (failure) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [api, tab, memoryPath]);

  async function mutate(operation, success = "saved") {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage(null);
    try {
      await operation();
      setMessage(success);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  async function refresh(url, options) {
    await api(url, options);
    if (tab === "skills") await reload();
    else if (tab === "memory") setMemories(await api(endpoint + "/" + memoryPath));
  }

  return <div className="automation-view">
    <section className="automation-content capability-center" aria-labelledby="capability-title">
      <div className="automation-heading"><h1 id="capability-title">{copy.title}</h1></div>
      <div className="automation-tabs capability-nav" role="group" aria-label={copy.title}>
        {["skills", "connectors", "memory"].map((item) => <button type="button" key={item} className="automation-button"
          disabled={busy} aria-pressed={tab === item} onClick={() => { setTab(item); setError(""); setMessage(null); }}>{copy[item]}</button>)}
      </div>
      {error ? <p role="status" className="chat-notice">{copy.errors[error] || copy.capabilityError}</p>
        : message && <p role="status" className="automation-empty">{copy[message]}</p>}
      {tab === "skills" ? (capabilities
        ? <Skills api={api} skills={capabilities.skills} copy={copy} busy={busy} mutate={mutate} refresh={refresh} />
        : <p className="automation-empty">{copy.loading}</p>)
        : tab === "connectors" ? <Connectors locale={locale} onSkills={() => setTab("skills")} api={api} copy={copy} onUse={onUse} />
        : memories ? <Memory api={api} locale={locale} projects={projects} project={project} selectProject={(id) => { setMemories(null); setProject(id); }} memories={memories} copy={copy} busy={busy} mutate={mutate} refresh={refresh} /> : !error && <p className="automation-empty">{copy.loading}</p>}
    </section>
  </div>;
}
