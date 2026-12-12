import { visible, resolveCitation } from "../../../../src/knowledge/scope.js";
import { database } from "../../../../src/database/client.js";
import { models } from "../../../../src/agent-runtime/model-options.js";
import {
  changeCollection,
  collections,
  createCollection,
  preview,
  writeSource,
} from "../../../../src/knowledge/catalog.js";
import { documents, readBlocks, search } from "../../../../src/knowledge/query.js";
import { json, readRequestBody, requestJson, workbenchHandler } from "../../../../src/workbench/http.js";
import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { downloadWorkspaceFile, workspaceUploadBytes } from "../../../../src/workbench/workspaces/files.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (request, workspace, { parts }) => {
  const [id, action] = parts;
  if (parts.length === 1 && id === "list") return json(await collections(workspace));
  if (parts.length === 2 && uuid.test(id) && action === "documents") return json(await documents(workspace, id));
  throw new RequestError("notFound", 404);
});

export const POST = workbenchHandler(
  async (request, workspace, { parts }) => {
    const [id, action] = parts;
    if (parts.length === 2 && uuid.test(id) && action === "upload") {
      const params = new URL(request.url).searchParams;
      if (!params.get("path")) throw new RequestError("invalidKnowledge", 400);
      return json(
        await writeSource(
          workspace,
          id,
          params.get("path"),
          await readRequestBody(request, workspaceUploadBytes),
          params.has("replace")
        )
      );
    }
    const data = await requestJson(request);
    if (!data || typeof data !== "object") throw new RequestError("invalidKnowledge", 400);
    if (parts.length === 1 && id === "scope") {
      if (!models.includes(data.model) || (data.projectId != null && !uuid.test(data.projectId)))
        throw new RequestError("invalidKnowledge", 400);
      return json(await visible(database(), workspace, data.projectId ?? null, data.model));
    }
    if (parts.length === 1 && id === "create") return json(await createCollection(workspace, data));
    if (parts.length === 1 && id === "preview") return json(await preview(workspace, data));
    if (parts.length !== 2 || !uuid.test(id)) throw new RequestError("notFound", 404);
    if (action === "import")
      return json(await writeSource(workspace, id, data.name, await downloadWorkspaceFile(workspace, data.name)));
    if (action === "delete-file" && typeof data.path === "string")
      return json(await writeSource(workspace, id, data.path, null));
    if (action === "search") return json(await search(workspace, id, data.query));
    if (action === "citation")
      return json(await readBlocks(workspace, await resolveCitation(workspace, id, data.runId, data.id), 1));
    if (action === "read") return json(await readBlocks(workspace, { ...data, collection_id: id }, 1));
    return json(await changeCollection(workspace, id, action, data));
  },
  { mutation: true }
);
