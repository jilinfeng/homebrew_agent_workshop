import { randomUUID } from "node:crypto";
import { runtimeConfig } from "../config/runtime.js";
import { database, transaction } from "../database/client.js";
import { encryptCredential, decryptCredential } from "../capabilities/credentials.js";
import { memoryEndpoint } from "../capabilities/memory-settings.js";
import { models } from "../agent-runtime/model-options.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { uuid, RequestError } from "../workbench/request.js";
import { digest, fail, folderPage, markdown, membership, searchIma, transport } from "./ima-api.js";

async function enabled(client) {
  return (
    process.env.W7_EXTERNAL === "on" &&
    process.env.W7_TOOLS !== "off" &&
    (await runtimeConfig(client)).capabilities.ima === true
  );
}
const aad = (w, id) => "ima:" + w + ":" + id;
const lock = (client, w, shared = false) =>
  client.query("SELECT pg_advisory_xact_lock" + (shared ? "_shared" : "") + "(hashtextextended($1,9162))", [w]);
async function connection(client, w) {
  return (await client.query("SELECT * FROM kb_ima WHERE workspace_id=$1", [w])).rows[0];
}
function apiFor(row, signal) {
  return transport(
    JSON.parse(decryptCredential(aad(row.workspace_id, row.connection_id), row.ciphertext)),
    signal,
  );
}
function candidate(row, value) {
  return encryptCredential(
    "selection:" + aad(row.workspace_id, row.connection_id),
    JSON.stringify({ ...value, expires: Date.now() + 900000 }),
  );
}
function decode(row, token) {
  try {
    const value = JSON.parse(decryptCredential("selection:" + aad(row.workspace_id, row.connection_id), token));
    if (value.expires > Date.now()) return value;
  } catch {}
  fail("imaStale");
}
function display(row, b) {
  const { id, name, path, version } = b;
  return { id, name, path, version, token: candidate(row, b) };
}
function summary(row) {
  return {
    enabled: true,
    revision: row?.revision ?? null,
    bindings: row?.bindings.map((b) => display(row, b)) ?? [],
  };
}
async function libraries(row, data) {
  const api = apiFor(row);
  const page = await api("search_knowledge_base", {
    query: String(data.query ?? "").slice(0, 100),
    limit: 20,
    cursor: data.cursor || "",
  });
  const items = (page.info_list ?? []).map((item) => {
    const library = item.kb_id ?? item.id,
      name = item.kb_name ?? item.name;
    if (!library || !name) fail();
    const old = row.bindings.find((b) => b.library === library);
    const b = old ?? { library, name, path: "", id: digest(row.connection_id + ":" + library) };
    return { ...display(row, b), creator: typeof item.creator === "string" ? item.creator : item.creator?.name };
  });
  return { items, next: page.is_end ? null : page.next_cursor };
}
async function mutate(w, revision, fn) {
  return transaction(database(), async (client) => {
    await lock(client, w);
    const row = await connection(client, w);
    if ((row?.revision ?? null) !== revision) fail("imaStale");
    return fn(client, row);
  });
}
export async function imaAction(w, action, data = {}) {
  const row = await connection(database(), w);
  if (action === "connection") {
    const info = summary(row);
    info.enabled = await enabled(database());
    if (info.enabled && models.includes(data.model)) {
      info.endpointVersion = memoryEndpoint(data.model);
      info.origin = new URL(modelProfile(data.model).baseUrl).origin;
    }
    return info;
  }
  if (action === "disconnect")
    return mutate(w, data.revision, async (client) => {
      await client.query("DELETE FROM kb_ima WHERE workspace_id=$1", [w]);
      return { ...summary(null), enabled: await enabled(client) };
    });
  if (!(await enabled(database()))) fail("imaDisabled");
  if (action === "preview") return preview(w, data);
  if (action === "connect") {
    const { clientId, apiKey } = data;
    if (![clientId, apiKey].every((v) => typeof v === "string" && /^[!-~]{1,512}$/.test(v))) fail("imaDenied");
    const id = randomUUID();
    const next = {
      workspace_id: w,
      connection_id: id,
      revision: randomUUID(),
      bindings: [],
      ciphertext: encryptCredential(aad(w, id), JSON.stringify({ clientId, apiKey })),
    };
    const page = await libraries(next, {});
    return mutate(w, data.revision, async (client) => {
      await client.query(
        `INSERT INTO kb_ima(workspace_id,connection_id,revision,ciphertext) VALUES($1,$2,$3,$4)
        ON CONFLICT(workspace_id) DO UPDATE SET connection_id=$2,revision=$3,ciphertext=$4,bindings='[]'`,
        [w, id, next.revision, next.ciphertext],
      );
      return { ...summary(next), page };
    });
  }
  if (!row || row.revision !== data.revision) fail("imaStale");
  if (action === "libraries") return libraries(row, data);
  if (action === "folders") {
    const b = decode(row, data.token);
    const page = await folderPage(apiFor(row), b.library, b.folder, data.cursor);
    const select = (folder, path) => display(row, { ...b, folder, path });
    const path = page.path.slice(1).map((p) => p.name);
    return {
      next: page.next,
      root: select(null, ""),
      current: select(b.folder ?? null, path.join(" / ")),
      items: page.items
        .filter((x) => x.media_type === 99 && x.media_id)
        .map((x) => select(x.media_id, [...path, x.title].join(" / "))),
    };
  }
  if (action === "bindings") {
    if (!Array.isArray(data.tokens) || data.tokens.length > 20) fail("invalidKnowledge");
    const bindings = data.tokens.map((token) => {
      const { id, name, library, folder = null, path } = decode(row, token);
      const prior = row.bindings.find((b) => b.library === library && b.folder === folder);
      return { id, name, library, folder, path, version: prior?.version ?? randomUUID() };
    });
    if (new Set(bindings.map((b) => b.library)).size !== bindings.length) fail("invalidKnowledge");
    return mutate(w, data.revision, async (client) => {
      const revision = randomUUID();
      await client.query("UPDATE kb_ima SET revision=$2,bindings=$3 WHERE workspace_id=$1", [
        w,
        revision,
        JSON.stringify(bindings),
      ]);
      return summary({ ...row, bindings, revision });
    });
  }
  fail("notFound", 404);
}

async function resolve(client, w, s) {
  if (!(await enabled(client))) fail("imaDisabled");
  const row = await connection(client, w);
  const b = row?.bindings.find((x) => x.id === s.bindingId && x.version === s.bindingVersion);
  if (!b) fail("imaStale");
  return { row, b };
}
export async function captureIma(client, w, session, model, input) {
  if (
    Object.keys(input).some(
      (k) => !["provider", "bindingId", "bindingVersion", "query", "endpointVersion"].includes(k),
    ) ||
    session.temporary ||
    input.provider !== "ima" ||
    typeof input.query !== "string" ||
    !input.query.trim() ||
    input.query.length > 500 ||
    input.endpointVersion !== memoryEndpoint(model)
  )
    fail("imaStale");
  const { b } = await resolve(client, w, input);
  return { bindingId: b.id, bindingVersion: b.version, query: input.query.trim(), project: session.project_id };
}
export async function guardIma(client, run, publish = false) {
  const s = run.kb_scope?.ima;
  if (!s) return;
  if (publish) await lock(client, run.workspace_id, true);
  if (
    s.project !== run.project_id ||
    run.kb_scope.model !== run.model ||
    memoryEndpoint(run.model) !== run.kb_scope.endpoint
  )
    fail("imaStale");
  return resolve(client, run.workspace_id, s);
}
async function read(api, id, signal) {
  return markdown(await api("get_media_info", { media_id: id }), signal);
}
export async function retrieveIma(client, run, signal) {
  const { row, b } = await guardIma(client, run);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const api = apiFor(row, deadline);
  try {
    const details = await api("get_knowledge_base", { ids: [b.library] });
    if (!details.infos?.[b.library]) fail("imaDenied");
    const result = await searchIma(
      api,
      b,
      run.kb_scope.ima.query,
      async (id) => {
        await guardIma(client, run);
        return read(api, id, deadline);
      },
      run.prompt,
    );
    return { ...result, name: b.name };
  } catch (e) {
    signal.throwIfAborted();
    if (e.message === "imaStale") throw e;
    return {
      docs: [],
      titles: [],
      issue: deadline.aborted ? "imaTimeout" : e instanceof RequestError ? e.message : "imaUnavailable",
    };
  }
}
// Network checks run before opening the publication transaction, also on recovery.
// The transaction then locks and verifies the local binding version again.
export async function verifyImaPublication(client, run) {
  const refs = Object.values(run.kb_state?.ima ?? {});
  if (!refs.length) return;
  const { row, b } = await guardIma(client, run);
  const api = apiFor(row, AbortSignal.timeout(10000));
  const allowed = membership(api, b);
  for (const ref of refs) {
    if (!(await allowed(ref))) fail("imaStale");
    if (ref.hash) {
      const info = await api("get_media_info", { media_id: ref.media_id });
      if (info.media_type !== 7 || !info.url_info?.url) fail("imaStale");
    }
  }
}
async function preview(w, { runId, id }) {
  if (!uuid.test(runId) || !/^K\d+$/.test(id)) fail("notFound", 404);
  const client = database();
  const {
    rows: [run],
  } = await client.query(
    `SELECT r.workspace_id,r.kb_scope,r.kb_state,r.model,s.project_id
    FROM p1_runs r JOIN p1_sessions s ON s.id=r.session_id AND s.workspace_id=r.workspace_id
    WHERE r.workspace_id=$1 AND r.id=$2 AND r.status='completed'`,
    [w, runId],
  );
  const ref = run?.kb_state?.ima?.[id];
  if (!ref?.hash || !run.kb_scope?.ima) fail("notFound", 404);
  const { row, b } = await guardIma(client, run);
  const signal = AbortSignal.timeout(10000),
    api = apiFor(row, signal);
  if (!(await membership(api, b)(ref))) fail("imaStale");
  const body = await read(api, ref.media_id, signal);
  await guardIma(client, run);
  const changed = ref.hash !== digest(body);
  const query = run.kb_scope.ima.query;
  const located = !changed && ref.anchor >= 0 && ref.highlightLength > 0;
  return {
    body,
    changed,
    offset: located ? ref.anchor : body.indexOf(query),
    length: located ? ref.highlightLength : query.length,
  };
}
