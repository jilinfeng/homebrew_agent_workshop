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
    const rows = await documents(this.workspace, id, cursor);
    return { items: rows.slice(0, 50), next: rows.length > 50 ? cursor + 50 : null };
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
