"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { gt, valid } from "semver";

const endpoint = "/api/capabilities/skillhub";

function LoadMore({ api, copy, page, setPage }) {
  const footer = useRef(null);
  const [state, setState] = useState("idle");

  useEffect(() => {
    if (state !== "idle" || page.manual || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setState("loading");
    }, { root: footer.current.closest(".automation-view"), rootMargin: "0px 0px 240px" });
    observer.observe(footer.current);
    return () => observer.disconnect();
  }, [state, page.manual]);

  useEffect(() => {
    if (state !== "loading") return;
    const controller = new AbortController();
    const params = new URLSearchParams({ page: page.page + 1, keyword: page.query });
    api(endpoint + "?" + params, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      const merged = new Map(page.skills.map(skill => [skill.slug, skill]));
      for (const skill of result.skills) merged.set(skill.slug, skill);
      // An overlapping page must not trigger an endless chain of requests.
      setPage({ ...result, query: page.query, skills: [...merged.values()],
        manual: merged.size === page.skills.length, more: result.more && result.skills.length > 0 });
    }).catch(() => {
      if (!controller.signal.aborted) setState("error");
    });
    return () => controller.abort();
  }, [api, page, setPage, state]);

  return <div className="hub-more" ref={footer} role="status">
    {state === "error" && <span>{copy.errors.hubUnavailable}</span>}
    <button type="button" className="automation-button" disabled={state === "loading"}
      onClick={() => setState("loading")}>
      {state === "loading" ? copy.loading : state === "error" ? copy.hubRetry : copy.hubMore}
    </button>
  </div>;
}

export default function SkillMarket({ skills, api, copy, busy, mutate, refresh, children }) {
  const [page, setPage] = useState(null);
  const [detail, setDetail] = useState(null);
  const [preview, setPreview] = useState(null);
  const [keyword, setKeyword] = useState("");
  const market = useRef(null);
  const listTop = useRef(0);
  const open = Boolean(page || detail);
  const current = detail && skills.find(skill => skill.hubSlug === detail.slug);
  const latest = current && valid(detail.version) && !gt(detail.version, current.version);
  const load = operation => mutate(operation, null);

  useLayoutEffect(() => {
    const view = market.current?.closest(".automation-view");
    if (view) view.scrollTop = detail ? 0 : listTop.current;
  }, [open, detail]);

  function browse() {
    load(async () => {
      const result = await api(endpoint + "?" + new URLSearchParams({ page: 1, keyword }));
      listTop.current = 0;
      const view = market.current?.closest(".automation-view");
      if (view) view.scrollTop = 0;
      setPage({ ...result, query: keyword, more: result.more && result.skills.length > 0 });
      setDetail(null);
      setPreview(null);
    });
  }

  function show(slug) {
    listTop.current = market.current?.closest(".automation-view")?.scrollTop ?? 0;
    load(async () => {
      const result = await api(endpoint + "/" + encodeURIComponent(slug));
      setDetail(result);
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
        onClick={browse}>{copy.market}</button>
    </div>
    {!open ? children(show) : <section ref={market} className="skill-market" aria-busy={busy}>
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
        <form className="hub-actions" onSubmit={event => { event.preventDefault(); browse(); }}>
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
        {page.more ? !busy && <LoadMore key={page.page} {...{ api, copy, page, setPage }} />
          : page.skills.length > 0 && <p className="hub-more" role="status">{copy.hubEnd}</p>}
      </>}
    </section>}
  </>;
}
