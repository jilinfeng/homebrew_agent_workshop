"use client";

import { useState } from "react";
import { gt, valid } from "semver";

const endpoint = "/api/capabilities/skillhub";

export default function SkillMarket({ skills, api, copy, busy, mutate, refresh, children }) {
  const [page, setPage] = useState(null);
  const [detail, setDetail] = useState(null);
  const [preview, setPreview] = useState(null);
  const [keyword, setKeyword] = useState("");
  const [query, setQuery] = useState("");
  const open = Boolean(page || detail);
  const current = detail && skills.find(skill => skill.hubSlug === detail.slug);
  const latest = current && valid(detail.version) && !gt(detail.version, current.version);
  const load = operation => mutate(operation, null);

  function browse(number, term) {
    load(async () => {
      const result = await api(endpoint + "?" + new URLSearchParams({ page: number, keyword: term }));
      setQuery(term);
      setPage(result);
      setDetail(null);
      setPreview(null);
    });
  }

  function show(slug) {
    load(async () => {
      setDetail(await api(endpoint + "/" + encodeURIComponent(slug)));
      setPreview(null);
    });
  }

  function close() {
    setDetail(null);
    setPreview(null);
    setPage(null);
  }

  function install() {
    const { slug, version, digest } = preview;
    if (!current && !window.confirm(copy.hubConfirm)) return;
    void mutate(async () => {
      await refresh(endpoint + "/install", { data: { slug, version, digest } });
      close();
    });
  }

  return <>
    <div className="hub-actions">
      <button className="automation-button" disabled={busy} aria-pressed={!open} onClick={close}>{copy.mine}</button>
      <button className="automation-button" disabled={busy} aria-pressed={open}
        onClick={() => browse(1, keyword)}>{copy.market}</button>
    </div>
    {!open ? children(show) : <section className="skill-market" aria-busy={busy}>
      {detail ? <div className="automation-card">
        <div className="automation-row">
          <button className="automation-button" disabled={busy} onClick={() => { setDetail(null); setPreview(null); }}>← {page ? copy.market : copy.mine}</button>
          <span>SkillHub · {detail.owner} · {detail.slug}</span>
        </div>
        <h2>{detail.name} · {current && current.version + " → "}{detail.version}</h2>
        <p>{detail.description}</p>
        {latest ? <p>{copy.upToDate}</p> : preview ? <>
          <h3>{preview.name} · SKILL.md</h3>
          <pre dir="auto">{preview.markdown}</pre>
          <p>{preview.files.join(" · ") || copy.noAttachments}</p>
          <p>{copy.hubNotice}</p>
          <button className="automation-primary" disabled={busy} onClick={install}>{current ? copy.upgrade : copy.install}</button>
        </> : <button className="automation-primary" disabled={busy}
          onClick={() => load(async () => setPreview(await api(endpoint + "/preview",
            { data: { slug: detail.slug, version: detail.version } })))}>{copy.hubPreview}</button>}
      </div> : <>
        <form className="hub-actions" onSubmit={event => { event.preventDefault(); browse(1, keyword); }}>
          <input type="search" aria-label={copy.hubSearch} maxLength={100} placeholder={copy.hubSearch}
            value={keyword} onChange={event => setKeyword(event.target.value)} />
          <button className="automation-primary" disabled={busy}>{copy.searchHub}</button>
        </form>
        {!page.skills.length && <p>{copy.hubEmpty}</p>}
        <ul className="automation-list capability-skills">{page.skills.map(skill =>
          <li key={skill.slug} className="automation-card">
            <h2>{skill.name}</h2><p className="hub-summary">{skill.description}</p>
            <button disabled={busy} className="automation-button" onClick={() => show(skill.slug)}>{copy.hubDetail}</button>
          </li>)}</ul>
        <div className="hub-actions">
          <button className="automation-button" disabled={busy || page.page === 1} onClick={() => browse(page.page - 1, query)}>{copy.prevHub}</button>
          <span>{page.page}</span>
          <button className="automation-button" disabled={busy || !page.more} onClick={() => browse(page.page + 1, query)}>{copy.nextHub}</button>
        </div>
      </>}
    </section>}
  </>;
}
