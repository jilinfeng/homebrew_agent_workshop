import { collections, unavailable } from "./catalog.js";
import { documents, search, readBlocks, previewBlock } from "./query.js";
import { resolveCitation } from "./scope.js";

// This adapter runs inside a workspace-scoped request. Model access is narrowed
// further by runSources before a tool receives document or collection IDs.
export class LocalKnowledgeProvider {
  capabilities = Object.freeze({ body: true, stable: true, locations: true, paging: true, derive: true });
  constructor(workspace) {
    this.workspace = workspace;
  }
  listCollections() {
    return collections(this.workspace);
  }
  async listDocuments(id, cursor = 0) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw unavailable();
    const rows = await documents(this.workspace, id);
    return { items: rows.slice(cursor, cursor + 50), next: cursor + 50 < rows.length ? cursor + 50 : null };
  }
  search(id, query) {
    return search(this.workspace, id, query);
  }
  read(ref) {
    return readBlocks(this.workspace, ref);
  }
  async resolveCitation(id, runId, code) {
    return previewBlock(this.workspace, await resolveCitation(this.workspace, id, runId, code));
  }
}

// No real ima transport is installed. Only a trusted, scoped connector may
// construct this adapter. Never forward a local search plan or private excerpts.
export class ImaKnowledgeProvider {
  capabilities = Object.freeze({ body: true, stable: false, locations: false, paging: true, derive: false });
  #connector;
  #selected;
  #issued = new Map();
  constructor(connector, selected) {
    this.#connector = connector;
    this.#selected = new Set(selected);
  }
  async listCollections() {
    if (process.env.W7_EXTERNAL !== "on") throw unavailable();
    return (await this.#connector.listCollections())
      .filter((c) => this.#selected.has(c.id))
      .map(({ id, name }) => ({ id, name }));
  }
  async #check(id) {
    if (!(await this.listCollections()).some((c) => c.id === id)) throw unavailable();
  }
  async listDocuments(id, cursor) {
    await this.#check(id);
    const { items, next } = await this.#connector.listDocuments(id, cursor);
    return { items: items.map(({ id, title }) => ({ id, title })), next };
  }
  async search(id, query) {
    await this.#check(id);
    if (
      typeof query !== "string" ||
      !query.trim() ||
      query.length > 500 ||
      !(await this.#connector.allowQuery(id, query))
    )
      throw unavailable();
    const hits = await this.#connector.search(id, query);
    return { hits: hits.map(({ document_id, title }) => ({ collection_id: id, document_id, title })) };
  }
  async read({ collection_id: id, document_id }) {
    await this.#check(id);
    const row = await this.#connector.read(id, document_id);
    if (!row?.body || row.document_id !== document_id || row.collection_id !== id) throw unavailable();
    const code = crypto.randomUUID();
    this.#issued.set(code, { collection_id: id, document_id });
    return { body: row.body, title: row.title, code, location: "document", current: true };
  }
  async resolveCitation(id, runId, code) {
    const ref = this.#issued.get(code);
    if (!ref || ref.collection_id !== id || runId !== this.#connector.runId) throw unavailable();
    return this.read(ref);
  }
}
