import { addRemote, listRemote, manageRemote } from "../../../../src/capabilities/remote-mcp.js";
import { adminSession } from "../../../../src/admin/auth.js";
import { memorySettings, updateMemorySettings } from "../../../../src/capabilities/memory-settings.js";
import { getEffectivePolicy, saveProjectPolicy, saveWorkspacePolicy } from "../../../../src/capabilities/memory-policy.js";
import { listConflicts, resolveConflict } from "../../../../src/capabilities/memory-conflicts.js";
import { deleteEpisode, listEpisodes } from "../../../../src/capabilities/memory-episodes.js";
import { RequestError, uuid } from "../../../../src/workbench/request.js";
import { json, requestJson, workbenchHandler } from "../../../../src/workbench/http.js";
import { browseHub, hubPackage } from "../../../../src/capabilities/skillhub.js";
import { configureSkillUse, uninstallSkill, importSkill, listSkills, skillAttachment, toggleSkill } from "../../../../src/capabilities/skills.js";
import { deleteMemory, listMemories, listMemoryRevisions, manageMemory, manageScope, saveMemory } from "../../../../src/capabilities/memory.js";
import { checkContext7, context7Settings } from "../../../../src/capabilities/mcp.js";
import { scriptSettings } from "../../../../src/capabilities/scripts.js";
import { runtimeConfig, workbenchModelOptions } from "../../../../src/config/runtime.js";

export const runtime = "nodejs";

export const GET = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  if (parts.length === 0) {
    const config = await runtimeConfig();
    return json({ skills: await listSkills(workspaceId, config), scripts: await scriptSettings(), modelOptions: await workbenchModelOptions(config) });
  }
  const [resource, id, action] = parts;
  const params = new URL(request.url).searchParams;
  if (resource === "mcp" && parts.length === 1) return json(await listRemote(workspaceId));
  if (resource === "skillhub" && parts.length <= 2) return json(await browseHub(params, id));
  if (parts.length === 1 && resource === "memory-settings") return json(await memorySettings(workspaceId));
  if (parts.length === 1 && resource === "memory-policy") {
    return json(await getEffectivePolicy(workspaceId, params.get("projectId") || null));
  }
  if (parts.length === 1 && resource === "memory-conflicts") {
    return json(await listConflicts(workspaceId, params.get("projectId") || null, { includeResolved: params.has("all") }));
  }
  if (parts.length === 1 && resource === "memory-episodes") {
    return json(await listEpisodes(workspaceId, params.get("projectId") || null, {
      query: params.get("q") || "",
      after: params.get("after") || null,
      before: params.get("before") || null,
      includeArchived: !params.has("activeOnly"),
    }));
  }
  if (parts.length === 1 && resource === "memory") return json(await listMemories(workspaceId, params.get("projectId")));
  if (parts.length === 3 && resource === "memory" && uuid.test(id) && action === "revisions") {
    return json(await listMemoryRevisions(workspaceId, id, params.get("projectId") || null));
  }
  if (parts.length === 1 && resource === "context7") {
    const [connection, admin] = await Promise.all([context7Settings(workspaceId), adminSession(request.headers)]);
    return json({ ...connection, manageUrl: admin ? `/admin/configuration?workspace=${workspaceId}&tab=mcp` : null });
  }
  if (parts.length === 3 && resource === "skills" && uuid.test(id) && action === "attachment") {
    const path = params.get("path");
    const data = await skillAttachment(workspaceId, id, path);
    return new Response(data, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1))}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  throw new RequestError("notFound", 404);
});

export const POST = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  if (parts[0] === "mcp" && parts.length === 1) return json(await addRemote(workspaceId, await requestJson(request, 4096)), 201);
  if (parts[0] === "mcp" && parts.length === 3) return json(await manageRemote(workspaceId, parts[1], parts[2]));
  if (parts.length === 2 && parts[0] === "skillhub" && ["preview", "install"].includes(parts[1])) {
    const install = parts[1] === "install";
    return json(await hubPackage(workspaceId, await requestJson(request, 1024), install), install ? 201 : 200);
  }
  if (parts.length === 1 && parts[0] === "skills") return json(await importSkill(workspaceId, await requestJson(request, 400000)), 201);
  if (parts.length === 1 && parts[0] === "memory-scope") return json(await manageScope(workspaceId, await requestJson(request, 1000000)));
  if (parts.length === 1 && parts[0] === "memory") return json(await saveMemory(workspaceId, null, await requestJson(request, 100000)), 201);
  if (parts.length === 3 && parts[0] === "memory-conflicts" && uuid.test(parts[1]) && parts[2] === "resolve") {
    return json(await resolveConflict(workspaceId, parts[1], await requestJson(request, 100000)));
  }
  if (parts.length === 2 && parts[0] === "context7" && parts[1] === "check") {
    if (!(await context7Settings(workspaceId)).enabled) throw new RequestError("connectionDisabled", 409);
    return json(await checkContext7(workspaceId));
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });

export const PATCH = workbenchHandler(async (request, workspaceId, { parts = [] }) => {
  const [resource, id] = parts;
  if (parts.length === 1 && resource === "memory-settings") return json(await updateMemorySettings(workspaceId, await requestJson(request)));
  if (parts.length === 1 && resource === "memory-policy") {
    const input = await requestJson(request, 16384);
    if (input?.projectId) return json(await saveProjectPolicy(workspaceId, input.projectId, input));
    return json(await saveWorkspacePolicy(workspaceId, input));
  }
  if (parts.length === 3 && resource === "skills" && uuid.test(id) && parts[2] === "use") {
    await configureSkillUse(workspaceId, id, await requestJson(request, 4096));
    return json({ ok: true });
  }
  if (parts.length === 2 && resource === "skills") {
    await toggleSkill(workspaceId, id, (await requestJson(request, 200))?.enabled);
    return json({ ok: true });
  }
  if (parts.length === 2 && resource === "memory" && uuid.test(id)) {
    const input = await requestJson(request, 100000);
    return json(await (input?.action ? manageMemory(workspaceId, id, input) : saveMemory(workspaceId, id, input)));
  }
  if (parts.length === 1 && resource === "context7") throw new RequestError("managedByAdmin", 403);
  throw new RequestError("notFound", 404);
}, { mutation: true });

export const DELETE = workbenchHandler(async (_request, workspaceId, { parts = [] }) => {
  if (parts.length === 2 && parts[0] === "skills") {
    await uninstallSkill(workspaceId, parts[1]);
    return json({ ok: true });
  }
  if (parts.length === 2 && parts[0] === "memory" && uuid.test(parts[1])) {
    await deleteMemory(workspaceId, parts[1], await requestJson(_request, 1024));
    return json({ ok: true });
  }
  if (parts.length === 2 && parts[0] === "memory-episodes" && uuid.test(parts[1])) {
    await deleteEpisode(workspaceId, parts[1]);
    return json({ ok: true });
  }
  throw new RequestError("notFound", 404);
}, { mutation: true });
