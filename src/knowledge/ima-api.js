import { get } from "node:https";
import { lookup } from "node:dns";
import { createHash } from "node:crypto";
import { RequestError } from "../workbench/request.js";

export const digest = (value) => createHash("sha256").update(value).digest("hex");
export function fail(code = "imaUnavailable", status = 409) {
  throw new RequestError(code, status);
}
const methods = new Set([
  "search_knowledge_base",
  "get_knowledge_base",
  "get_knowledge_list",
  "search_knowledge",
  "get_media_info",
]);
const status = new Map([
  [220030, "imaRestricted"],
  [110030, "imaDenied"],
  [110021, "imaLimited"],
]);

async function bytes(stream, max) {
  let length = 0;
  const chunks = [];
  for await (const chunk of stream) {
    if ((length += chunk.length) > max) fail("imaTooLarge");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function transport({ clientId, apiKey }, signal = AbortSignal.timeout(10000)) {
  return async (method, input) => {
    if (!methods.has(method)) fail();
    try {
      const response = await fetch("https://ima.qq.com/openapi/wiki/v1/" + method, {
        method: "POST",
        redirect: "error",
        signal,
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "ima-openapi-clientid": clientId,
          "ima-openapi-apikey": apiKey,
        },
        body: JSON.stringify(input),
      });
      if (response.status >= 500) fail("imaUpstream");
      if (!response.ok)
        fail(
          response.status === 429
            ? "imaLimited"
            : [401, 403].includes(response.status)
              ? "imaHttpDenied"
              : "imaUnavailable",
        );
      if (!response.body) fail("imaInvalidResponse");
      const payload = JSON.parse((await bytes(response.body, 2097152)).toString());
      if (!Number.isInteger(payload?.code)) fail("imaInvalidResponse");
      const { code, data } = payload;
      if (code !== 0) fail(status.get(code) ?? "imaUnavailable");
      if (!data || typeof data !== "object" || Array.isArray(data)) fail("imaInvalidResponse");
      return data;
    } catch (e) {
      if (e instanceof RequestError) throw e;
      if (e instanceof SyntaxError) fail("imaInvalidResponse");
      fail(signal.aborted ? "imaTimeout" : "imaUnavailable");
    }
  };
}

// Only the verified Markdown host. Resolve once on the actual socket, never follow redirects.
function publicAddress(host, options, callback) {
  lookup(host, { family: 4 }, (error, address) => {
    if (error) return callback(error);
    const [a, b] = address.split(".").map(Number);
    if (
      [0, 10, 127].includes(a) ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && [0, 168].includes(b)) ||
      (a === 198 && [18, 19].includes(b))
    )
      return callback(new Error("blocked"));
    callback(null, address, 4);
  });
}
export async function markdown(media, signal) {
  if (media.media_type !== 7 || !media.url_info?.url) fail("imaRestricted");
  const url = new URL(media.url_info.url);
  if (url.origin !== "https://skb.ima.myqcloud.com" || url.username || url.password) fail();
  const headers = media.url_info.headers ?? {};
  if (
    Object.keys(headers).some(
      (k) => !/^X-IMA-(Create-URL-Time|Platform|Resource-Category|Sign|Trace-ID|UID-SHA256)$/i.test(k),
    )
  )
    fail();
  const response = await new Promise((resolve, reject) => {
    get(url, { signal, headers, agent: false, family: 4, lookup: publicAddress }, resolve).on("error", reject);
  });
  if (
    response.statusCode !== 200 ||
    !/^text\/(markdown|plain)(;|$)/i.test(response.headers["content-type"] ?? "")
  ) {
    response.destroy();
    fail("imaRestricted");
  }
  const body = new TextDecoder("utf-8", { fatal: true }).decode(await bytes(response, 1048576));
  if (!body.trim()) fail();
  return body;
}

export async function folderPage(api, library, folder, cursor = "") {
  const page = await api("get_knowledge_list", {
    knowledge_base_id: library,
    folder_id: folder || undefined,
    limit: 50,
    cursor,
  });
  const path = page.current_path;
  if (
    !Array.isArray(path) ||
    !path.length ||
    (folder && path.at(-1).folder_id !== folder) ||
    path.some((p, i) => !p.folder_id || (i && p.parent_folder_id !== path[i - 1].folder_id))
  )
    fail("imaIncomplete");
  return { path, items: page.knowledge_list ?? [], next: page.is_end === true ? null : page.next_cursor };
}

const validHint = (cursor) => typeof cursor === "string" && /^[!-~]{1,512}$/.test(cursor);

// One bounded scan per parent, even when several hits share a directory.
export function membership(api, binding, hints = new Map()) {
  const folders = new Map();
  let remaining = 12;
  return async (hit) => {
    const parent = hit.parent_folder_id;
    if (!parent || !hit.media_id) fail("imaIncomplete");
    if (!folders.has(parent)) folders.set(parent, { ids: new Map(), next: "", pages: new Map(), seen: new Set() });
    const cache = folders.get(parent);
    async function loadPage(cursor) {
      if (cache.pages.has(cursor)) return;
      if (remaining-- <= 0) fail("imaIncomplete");
      const page = await folderPage(api, binding.library, parent, cursor);
      if (binding.folder && !page.path.some((p) => p.folder_id === binding.folder)) {
        cache.ids.clear();
        cache.next = null;
        return;
      }
      for (const item of page.items) {
        if (item.parent_folder_id === parent && item.media_type !== 99) {
          cache.ids.set(item.media_id, item);
          if (validHint(cursor)) hints.set(item.media_id, cursor);
        }
      }
      cache.pages.set(cursor, page.next);
    }
    // A cursor only locates a page. Recheck ancestry and membership on every
    // new operation, scanning from the start if pagination has shifted.
    if (validHint(hit.pageHint) && !cache.ids.has(hit.media_id) && cache.next !== null) {
      try {
        await loadPage(hit.pageHint);
      } catch (e) {
        if (e.message !== "imaUnavailable") throw e;
      }
    }
    while (!cache.ids.has(hit.media_id) && cache.next !== null) {
      const cursor = cache.next;
      if (cache.seen.has(cursor)) fail("imaIncomplete");
      cache.seen.add(cursor);
      await loadPage(cursor);
      if (cache.next === null) return false;
      cache.next = cache.pages.get(cursor);
      if (cache.next !== null && !cache.next) fail("imaIncomplete");
    }
    const found = cache.ids.get(hit.media_id);
    return !!found && found.media_type === hit.media_type;
  };
}

// Rank locally before reading. Never forward the private question to ima.
function titleScore(title, question) {
  const pairs = new Set();
  for (const word of title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    for (let i = 1; i < word.length; i++) {
      const pair = word.slice(i - 1, i + 1);
      if (question.includes(pair)) pairs.add(pair);
    }
  }
  return pairs.size;
}

export async function searchIma(api, binding, query, read, prompt = "") {
  const result = await api("search_knowledge", { knowledge_base_id: binding.library, query, cursor: "" });
  const hits = result.info_list ?? [];
  const hints = new Map();
  const allowed = membership(api, binding, hints);
  const docs = [],
    titles = [];
  let issue,
    attempts = 0;
  const question = prompt.toLowerCase();
  const ranked = hits.slice(0, 30).map((hit) => ({
    hit,
    score: titleScore(String(hit.title ?? "").slice(0, 240), question),
  }));
  ranked.sort((a, b) => b.score - a.score);
  const seen = new Set();
  const ambiguous = ranked.length > 2 && ranked[0].score === ranked[2].score && question.length > query.length;
  for (const { hit, score } of ranked) {
    if (
      attempts >= 5 ||
      (docs.length >= 2 && (!ambiguous || docs.length >= 5 || docs.some((d) => d.score > ranked[0].score)))
    )
      break;
    if (seen.has(hit.media_id)) continue;
    seen.add(hit.media_id);
    if (!hit.media_id || hit.media_type === 99) continue;
    if (binding.folder && !(await allowed(hit))) continue;
    const title = String(hit.title ?? "").slice(0, 240);
    if (titles.length < 5) titles.push(title);
    if (hit.media_type === 7) {
      try {
        if (!binding.folder && !(await allowed(hit))) continue;
        attempts++;
        const body = await read(hit.media_id);
        let anchor = body.indexOf(query),
          best = score,
          highlightLength = query.length;
        for (const match of body.matchAll(/^#{1,6}[ \t]+(.{1,200})$/gm)) {
          const relevance = titleScore(match[1], question);
          if (relevance > best) {
            best = relevance;
            const keyword = match[0].indexOf(query);
            anchor = match.index + Math.max(keyword, 0);
            highlightLength = keyword < 0 ? match[0].length : query.length;
          }
        }
        const at = Math.max(0, anchor - 1400);
        docs.push({
          hit,
          title,
          anchor,
          highlightLength,
          score: best,
          hash: digest(body),
          text: body.slice(at, at + 4000),
        });
        continue;
      } catch (e) {
        if (e.message !== "imaRestricted") throw e;
        issue = "imaRestricted";
        break;
      }
    }
    const snippet = hit.highlight_content?.replace(/<[^>]*>/g, "").trim();
    if (snippet && docs.length < 2 && (binding.folder || (await allowed(hit))))
      docs.push({ hit, title, score, snippet: true, text: snippet.slice(0, 1000) });
  }
  if (docs.length > 2) docs.sort((a, b) => b.score - a.score);
  return {
    attempts,
    docs: docs.slice(0, 2).map((doc) => ({ ...doc, pageHint: hints.get(doc.hit.media_id) })),
    titles,
    issue:
      issue ??
      (docs.length
        ? null
        : titles.length
          ? "imaTitles"
          : hits.length > 30 || result.is_end === false
            ? "imaIncomplete"
            : "imaEmpty"),
  };
}
