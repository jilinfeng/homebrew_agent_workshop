"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronRight, Folder, GitBranch, MessageCircle, Plus, Search } from "lucide-react";
import { translations } from "./i18n.js";
import { projectCopy } from "./projects.jsx";

const formats = new Map();
export function recentTime(value, locale, copy) {
  if (!formats.has(locale)) formats.set(locale, {
    time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }),
    date: new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }),
  });
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return formats.get(locale).time.format(date);
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return copy.yesterday;
  return formats.get(locale).date.format(date);
}

function ChatRow({ chat, activeId, locale, onSelect, nested = false }) {
  const selected = activeId === chat.id;
  return <button type="button" className={nested ? "project-session history-item" : "recent-item history-item"}
    aria-current={selected ? "page" : undefined} onClick={() => onSelect(chat.id)}>
    {!nested && <MessageCircle size={15} strokeWidth={1.7} />}
    <span title={chat.title}>{chat.title}</span>
    <time dateTime={chat.updatedAt}>{recentTime(chat.updatedAt, locale, translations[locale])}</time>
  </button>;
}

function ProjectSessions({ api, projectId, locale, activeId, onSelect }) {
  const copy = projectCopy[locale];
  const [page, setPage] = useState({ chats: [], loading: true });
  const [request, setRequest] = useState({ before: null });
  const list = useRef(null);

  useEffect(() => {
    list.current.firstElementChild?.scrollIntoView({ block: "nearest" });
  }, []);
  useEffect(() => {
    list.current.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [activeId, page.chats[0]?.id]);

  useEffect(() => {
    const controller = new AbortController();
    const query = request.before ? "?before=" + request.before : "";
    api(`/api/projects/${projectId}/chats${query}`, { signal: controller.signal }).then(({ chats, next }) => {
      if (controller.signal.aborted) return;
      setPage((prior) => {
        // Another device can update the cursor chat while this list is open.
        const seen = new Set(prior.chats.map((chat) => chat.id));
        return { chats: [...prior.chats, ...chats.filter((chat) => !seen.has(chat.id))], next };
      });
    }).catch(() => {
      if (!controller.signal.aborted) setPage((prior) => ({ ...prior, loading: false, error: true }));
    });
    return () => controller.abort();
  }, [api, projectId, request]);

  return <div ref={list} className="project-sessions">
    {page.chats.map((chat) => <ChatRow key={chat.id} nested {...{ chat, activeId, locale, onSelect }} />)}
    {page.loading ? <p role="status">{copy.loading}</p> : page.error || page.next ?
      <button type="button" className="history-more" onClick={() => {
        setPage({ ...page, loading: true, error: false });
        setRequest({ before: page.next });
      }}>{page.error ? copy.retry : copy.moreChats}</button> :
      !page.chats.length && <p>{copy.emptyChats}</p>}
  </div>;
}

function ProjectGroup({ project, active, latest, onNew, ...props }) {
  const [open, setOpen] = useState(active);
  const copy = projectCopy[props.locale];
  const Icon = project.git ? GitBranch : Folder;
  useEffect(() => { if (active) setOpen(true); }, [active]);

  return <li>
    <div className="history-project" data-active={active}>
      <button type="button" className="history-folder" aria-expanded={open} title={project.name}
        onClick={() => setOpen(!open)}>
        <ChevronRight size={13} /><Icon size={16} strokeWidth={1.7} /><span>{project.name}</span>
      </button>
      <button type="button" className="icon-button" aria-label={copy.newChat + " · " + project.name}
        title={copy.newChat} onClick={() => onNew(project)}><Plus size={15} /></button>
    </div>
    {open && <ProjectSessions key={latest} projectId={project.id} {...props} />}
  </li>;
}

export default function SidebarHistory({ api, chats, locale, activeId, activeProjectId, onSelect, onNew, onSearch,
  directory, projects, onProjects }) {
  const copy = translations[locale];
  const labels = projectCopy[locale];
  const [expanded, setExpanded] = useState(true);
  const [recentOpen, setRecentOpen] = useState(true);
  // Refresh only the project with a newly updated chat, keeping other groups' loaded pages.
  const latest = new Map();
  for (const chat of chats) {
    if (chat.projectId && !latest.has(chat.projectId)) latest.set(chat.projectId, JSON.stringify([chat.updatedAt, chat.title]));
  }

  return <div className="sidebar-history">
    {onProjects && <section className="history-projects" aria-label={labels.title}>
      <div className="history-heading">
        <button type="button" className="history-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {labels.title}<ChevronRight size={13} />
        </button>
        <button type="button" className="projects-entry" aria-current={projects ? "page" : undefined}
          onClick={onProjects}>{labels.manage}<ArrowUpRight size={13} /></button>
      </div>
      <ul className="history-groups" hidden={!expanded}>
        {directory.error && <li><button type="button" className="history-more" onClick={directory.retry}>{labels.retry}</button></li>}
        {!directory.error && !directory.items.length && <li role="status">{directory.loading ? labels.loading : labels.noProjects}</li>}
        {directory.items.map((project) => <ProjectGroup key={project.id} active={project.id === activeProjectId}
          latest={latest.get(project.id)} {...{ api, project, onNew, locale, activeId, onSelect }} />)}
      </ul>
    </section>}
    <section className="recents" aria-label={copy.recent}>
      <div className="history-heading recents-label">
        <button type="button" className="history-toggle" aria-expanded={recentOpen} onClick={() => setRecentOpen(!recentOpen)}>
          {copy.recent}<ChevronRight size={13} />
        </button>
        <button type="button" className="icon-button" onClick={onSearch} aria-label={copy.findRecent} title={copy.findRecent}><Search size={15} /></button>
      </div>
      <div className="recents-list" hidden={!recentOpen}>
        {chats.length ? chats.map((chat) => <ChatRow key={chat.id} {...{ chat, activeId, locale, onSelect }} />)
          : <p className="empty-recents">{copy.recentEmpty}</p>}
      </div>
    </section>
  </div>;
}
