import { database, transaction } from "../database/client.js";
import { modelProfile } from "../agent-runtime/pi-session.js";
import { models } from "../agent-runtime/model-options.js";
import { RequestError, uuid } from "../workbench/request.js";
import { digest } from "./memory-files.js";
import { normalizeEmbeddingConfig, purgeWorkspaceEmbeddings } from "./memory-embeddings.js";
import { DEFAULT_POLICY_PROMPT } from "./memory-policy.js";

function destination(model) {
  const { provider, baseUrl, id } = modelProfile(model);
  const hash = digest(JSON.stringify([provider, baseUrl, id]));
  return { hash, origin: new URL(baseUrl).origin, id };
}

export const memoryEndpoint = (model) => destination(model).hash;

export function organizerModel() {
  const name = process.env.MEMORY_ORGANIZER_MODEL;
  return ["deepseek", "qwen"].includes(name) ? name : null;
}

export function organizerTarget() {
  const model = organizerModel();
  return model ? `${model}:${memoryEndpoint(model)}` : null;
}

export async function memorySettings(workspace, client = database()) {
  const { rows: [row] } = await client.query(`SELECT enabled,version,endpoints,organizer,semantic,
    policy_prompt AS "policyPrompt", policy_version AS "policyVersion",
    multi_turn_consent AS "multiTurnConsent", embedding_config AS "embeddingConfig",
    ARRAY(SELECT id FROM p5_projects p WHERE p.workspace_id=$1 AND p.id=ANY(s.excluded)) AS excluded
    FROM memory_settings s WHERE workspace_id=$1`, [workspace]);
  const destinations = Object.fromEntries(models.map((m) => [m, destination(m)]));
  const organizer = organizerModel();
  const automatic = Boolean(row?.enabled && organizer && row.organizer === organizer &&
    row.endpoints[organizer] === destinations[organizer].hash);
  return {
    semanticAvailable: Boolean(organizer),
    semantic: Boolean(row?.semantic && automatic),
    multiTurnConsent: Boolean(row?.multiTurnConsent && automatic),
    policyPrompt: row?.policyPrompt ?? "",
    policyVersion: row?.policyVersion ?? null,
    defaultPolicyPrompt: DEFAULT_POLICY_PROMPT,
    embeddingConfig: row?.embeddingConfig ?? null,
    organizer, automatic,
    enabled: row?.enabled ?? true, version: row?.version ?? null, destinations,
    models: models.filter((model) => row?.endpoints[model] && row.endpoints[model] === destinations[model].hash),
    excluded: row?.excluded ?? [],
  };
}

export function updateMemorySettings(workspace, input) {
  return transaction(database(), async (client) => {
    if (typeof input?.enabled !== "boolean" || !Array.isArray(input.models) || input.models.some((m) => !models.includes(m)) ||
        !Array.isArray(input.excluded) || input.excluded.some((id) => !uuid.test(id)) ||
        (input.version !== null && !uuid.test(input.version))) throw new RequestError("invalidMemory", 400);
    const { rowCount } = await client.query("SELECT FROM p5_projects WHERE workspace_id=$1 AND id=ANY($2::uuid[])", [workspace, input.excluded]);
    if (rowCount !== input.excluded.length) throw new RequestError("notFound", 404);
    if (input.models.some((m) => input.destinations?.[m]?.hash !== memoryEndpoint(m))) {
      throw new RequestError("memoryConflict", 409);
    }
    // Serialize consent changes with the version check and commit of an approved edit.
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,421809))", [workspace]);
    const organizer = organizerModel();
    if (typeof input.automatic !== "boolean" || (input.automatic && (!organizer || input.organizer !== organizer || !input.enabled || !input.models.includes(organizer)))) {
      throw new RequestError("invalidMemory", 400);
    }
    const multiTurnConsent = Boolean(input.automatic && input.multiTurnConsent === true);
    const semantic = Boolean(input.automatic && input.semantic === true);
    const prior = (await client.query(
      `SELECT embedding_config AS "embeddingConfig" FROM memory_settings WHERE workspace_id = $1`, [workspace],
    )).rows[0]?.embeddingConfig ?? null;
    const hasEmbeddingField = Object.hasOwn(input, "embeddingConfig");
    let nextEmbedding = prior;
    if (hasEmbeddingField) {
      if (input.embeddingConfig === null || input.embeddingConfig?.enabled === false) {
        nextEmbedding = null;
      } else {
        nextEmbedding = normalizeEmbeddingConfig(input.embeddingConfig);
        if (!nextEmbedding) throw new RequestError("invalidMemory", 400);
      }
    }
    const values = [
      workspace,
      input.enabled,
      Object.fromEntries(input.models.map((m) => [m, memoryEndpoint(m)])),
      input.excluded,
      input.automatic ? organizer : null,
      semantic,
      multiTurnConsent,
      nextEmbedding,
    ];
    const result = input.version === null
      ? await client.query(
          `INSERT INTO memory_settings(workspace_id,enabled,endpoints,excluded,organizer,semantic,multi_turn_consent,embedding_config)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
          values,
        )
      : await client.query(
          `UPDATE memory_settings SET enabled=$2,endpoints=$3,excluded=$4,organizer=$5,semantic=$6,
             multi_turn_consent=$7,embedding_config=$8,version=gen_random_uuid()
           WHERE workspace_id=$1 AND version=$9`,
          [...values, input.version],
        );
    if (!result.rowCount) throw new RequestError("memoryConflict", 409);
    // Clear stale embeddings and caches whenever embedding authorization is revoked or model/dimension changes.
    if (hasEmbeddingField && (prior?.hash ?? null) !== (nextEmbedding?.hash ?? null)) {
      await purgeWorkspaceEmbeddings(workspace, client);
    }
    return memorySettings(workspace, client);
  });
}
