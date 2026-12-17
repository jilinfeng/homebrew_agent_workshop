// Read-only P0 probe. Print no titles, excerpts, IDs, URLs or credentials.
import { readFile, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

class ProbeError extends Error {}
const reason = e => e instanceof ProbeError ? e.message : "networkOrInvalidResponse";
const endpoints = new Set(["wiki/v1/get_knowledge_base", "wiki/v1/get_knowledge_list",
  "wiki/v1/search_knowledge_base", "wiki/v1/search_knowledge",
  "wiki/v1/get_media_info", "note/v1/get_doc_content"]);

async function credential(name) {
  const path = resolve(homedir(), ".config/ima", name);
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new ProbeError("missingOrInsecureCredential");
  const value = (await readFile(path, "utf8")).trim();
  if (!value || /\s/.test(value)) throw new ProbeError("invalidCredential");
  return value;
}

export async function probe(library, query, request = fetch) {
  if (!library?.trim() || !query?.trim() || query.length > 500)
    throw new ProbeError("usage: node scripts/w7/ima-probe.mjs <exact-library-name> <keyword>");
  const headers = {
    "Content-Type": "application/json",
    "ima-openapi-clientid": await credential("client_id"),
    "ima-openapi-apikey": await credential("api_key"),
  };
  async function post(path, payload) {
    if (!endpoints.has(path)) throw new ProbeError("blocked");
    const res = await request("https://ima.qq.com/openapi/" + path, {
      method: "POST", headers, body: JSON.stringify(payload), redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new ProbeError("http" + res.status);
    const chunks = [];
    let size = 0;
    for await (const part of res.body) {
      size += part.length;
      if (size > 4194304) throw new ProbeError("responseTooLarge");
      chunks.push(part);
    }
    const { code, data } = JSON.parse(Buffer.concat(chunks).toString());
    if (code !== 0 || !data) throw new ProbeError(Number.isInteger(code) ? "api" + code : "invalidResponse");
    return data;
  }
  const ids = new Set();
  const cursors = new Set();
  let cursor = "";
  for (;;) {
    if (cursors.has(cursor) || cursors.size >= 5) throw new ProbeError("librarySearchIncomplete");
    cursors.add(cursor);
    const page = await post("wiki/v1/search_knowledge_base", { query: library, cursor, limit: 20 });
    for (const item of page.info_list ?? []) {
      const name = item.kb_name ?? item.name;
      const id = item.kb_id ?? item.id;
      if (!name || !id) throw new ProbeError("invalidLibraryResponse");
      if (name === library) ids.add(id);
    }
    if (page.is_end === true) break;
    cursor = page.next_cursor;
    if (!cursor) throw new ProbeError("librarySearchIncomplete");
  }
  if (ids.size !== 1) throw new ProbeError(ids.size ? "ambiguousLibrary" : "libraryNotFound");
  const [knowledge_base_id] = ids;
  const details = await post("wiki/v1/get_knowledge_base", { ids: [knowledge_base_id] });
  if (details.infos?.[knowledge_base_id]?.name !== library) throw new ProbeError("libraryMismatch");
  const root = await post("wiki/v1/get_knowledge_list", { knowledge_base_id, limit: 5, cursor: "" });
  const result = await post("wiki/v1/search_knowledge", { knowledge_base_id, query, cursor: "" });
  const hits = result.info_list ?? [];
  const samples = [];
  const seen = new Set();
  for (const hit of hits) {
    if (!hit.media_id || seen.has(hit.media_id)) continue;
    seen.add(hit.media_id);
    const sample = { type: hit.media_type ?? null, highlight: Boolean(hit.highlight_content), original: "unavailable" };
    samples.push(sample);
    try {
      const media = await post("wiki/v1/get_media_info", { media_id: hit.media_id });
      sample.type = Number.isInteger(media.media_type) ? media.media_type : null;
      if (sample.type === 11 && media.notebook_ext_info?.notebook_id) {
        const note = await post("note/v1/get_doc_content", {
          note_id: media.notebook_ext_info.notebook_id, target_content_format: 0,
        });
        if (typeof note.content === "string" && note.content.trim()) {
          sample.original = "noteText";
          sample.keywordInText = note.content.includes(query);
        }
      } else if (media.url_info?.url) {
        const url = new URL(media.url_info.url);
        sample.original = "urlNotOpened";
        sample.https = url.protocol === "https:";
        sample.requiresHeaders = !!Object.keys(media.url_info.headers ?? {}).length;
        sample.hasQuery = !!url.search;
        sample.hasFragment = !!url.hash;
      }
    } catch (e) {
      sample.error = reason(e);
      if (["api220030", "api110021", "api110030", "http429", "http401", "http403"].includes(sample.error)) break;
    }
    if (samples.length === 5) break;
  }
  return {
    rootSampleSize: root.knowledge_list?.length ?? 0,
    firstPageHits: hits.length,
    distinctMedia: new Set(hits.map(hit => hit.media_id).filter(Boolean)).size,
    titleMatches: hits.filter(hit => hit.title?.includes(query)).length,
    pdfHits: hits.filter(hit => hit.media_type === 1).length,
    highlights: hits.filter(hit => hit.highlight_content?.trim()).length,
    more: typeof result.is_end === "boolean" ? !result.is_end : null,
    samples,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  probe(process.argv[2], process.argv[3]).then(report => console.log(JSON.stringify(report, null, 2)))
    .catch(e => { console.error(reason(e)); process.exitCode = 1; });
}
