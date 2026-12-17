import { imaAction } from "../../../../src/knowledge/ima.js";
import { LocalKnowledgeProvider } from "../../../../src/knowledge/providers.js";
import { inspectSources, inspection } from "../../../../src/knowledge/inspection.js";
import { wikiStatus, editWiki } from "../../../../src/knowledge/wiki.js";
import { visible } from "../../../../src/knowledge/scope.js";
import { database } from "../../../../src/database/client.js";
import { models } from "../../../../src/agent-runtime/model-options.js";
import { changeCollection, createCollection, preview, replacementTarget, writeSource } from "../../../../src/knowledge/catalog.js";
import { previewBlock } from "../../../../src/knowledge/query.js";
import { json, readRequestBody, requestJson, workbenchHandler } from "../../../../src/workbench/http.js";
import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { downloadWorkspaceFile, workspaceUploadBytes } from "../../../../src/workbench/workspaces/files.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (request, workspace, { parts }) => {
  const [id, action] = parts;
  if (parts.length === 1 && id === "list") return json(await new LocalKnowledgeProvider(workspace).listCollections());
  if (parts.length === 2 && uuid.test(id) && action === "wiki") return json(await wikiStatus(workspace, id));
  if (parts.length === 2 && uuid.test(id) && action === "documents") {
    const cursor = Number(new URL(request.url).searchParams.get("cursor") ?? 0);
    return json(await new LocalKnowledgeProvider(workspace).listDocuments(id, cursor));
  }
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
          params.get("replace")
        )
      );
    }
    const data = await requestJson(request);
    if (!data || typeof data !== "object") throw new RequestError("invalidKnowledge", 400);
    if (parts.length === 2 && id === "ima") return json(await imaAction(workspace,action,data));
    if (parts.length === 1 && id === "scope") {
      if (!models.includes(data.model) || (data.projectId != null && !uuid.test(data.projectId)))
        throw new RequestError("invalidKnowledge", 400);
      return json(await visible(database(), workspace, data.projectId ?? null, data.model));
    }
    if (parts.length === 1 && id === "create") return json(await createCollection(workspace, data));
    if (parts.length === 1 && id === "preview") return json(await preview(workspace, data));
    if (parts.length !== 2 || !uuid.test(id)) throw new RequestError("notFound", 404);
    if (action === "inspect") return json(await inspectSources(workspace, id, data.phrase));
    if (action === "inspection") return json(await inspection(workspace, id, data.offset));
    if (action === "wiki") return json(await editWiki(workspace, id, data));
    if (action === "import")
      return json(await writeSource(workspace, id, data.name, await downloadWorkspaceFile(workspace, data.name)));
    if (action === "replacement-target") return json(await replacementTarget(workspace, id, data.path));
    if (action === "delete-file" && typeof data.path === "string")
      return json(await writeSource(workspace, id, data.path, null, data.sourceToken));
    if (action === "search") return json(await new LocalKnowledgeProvider(workspace).search(id, data.query));
    if (action === "citation")
      return json(await new LocalKnowledgeProvider(workspace).resolveCitation(id, data.runId, data.id));
    if (action === "read") return json(await previewBlock(workspace, { ...data, collection_id: id }));
    return json(await changeCollection(workspace, id, action, data));
  },
  { mutation: true }
);
