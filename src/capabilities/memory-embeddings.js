import { createHash } from "node:crypto";
import { database } from "../database/client.js";
import { hasCredential } from "./memory-credentials.js";

// Short-lived foreground query embedding cache isolated by workspace, scope, version and model hash.
const queryCache = new Map();
const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 256;

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function embeddingConfigHash(cfg) {
  if (!cfg?.baseUrl || !cfg?.model || !cfg?.dimensions) return null;
  return createHash("sha256")
    .update(JSON.stringify([cfg.provider ?? "openai-compatible", cfg.baseUrl.replace(/\/$/, ""), cfg.model, Number(cfg.dimensions)]))
    .digest("hex");
}

export function normalizeEmbeddingConfig(input) {
  if (!input || input.enabled !== true) return null;
  const baseUrl = typeof input.baseUrl === "string" ? input.baseUrl.trim().replace(/\/$/, "") : "";
  const model = typeof input.model === "string" ? input.model.trim() : "";
  const dimensions = Number(input.dimensions);
  if (!baseUrl || !model || !Number.isInteger(dimensions) || dimensions < 16 || dimensions > 4096) return null;
  try {
    const parsed = new URL(baseUrl);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
  } catch {
    return null;
  }
  const cfg = {
    enabled: true,
    provider: typeof input.provider === "string" && input.provider.trim() ? input.provider.trim().slice(0, 64) : "openai-compatible",
    baseUrl,
    model,
    dimensions,
  };
  cfg.hash = embeddingConfigHash(cfg);
  return cfg;
}

export function clearEmbeddingCache(workspace = null) {
  if (!workspace) {
    queryCache.clear();
    return;
  }
  const prefix = `${workspace}:`;
  for (const key of queryCache.keys()) {
    if (key.startsWith(prefix)) queryCache.delete(key);
  }
}

function getCacheKey(workspace, projectId, settingsVersion, cfgHash, text) {
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 24);
  return `${workspace}:${projectId ?? "personal"}:${settingsVersion ?? "none"}:${cfgHash}:${digest}`;
}

export async function requestEmbedding(text, cfg, { timeoutMs = 35, apiKey = process.env.MEMORY_EMBEDDING_API_KEY || "" } = {}) {
  if (!cfg?.enabled || !cfg.baseUrl || !cfg.model || typeof text !== "string") return null;
  const cleaned = text.trim().slice(0, 4000);
  if (!cleaned || hasCredential(cleaned) || timeoutMs <= 0) return null;
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const response = await fetch(`${cfg.baseUrl}/embeddings`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
    headers,
    body: JSON.stringify({ model: cfg.model, input: cleaned, ...(cfg.dimensions && { dimensions: cfg.dimensions }) }),
  });
  if (!response.ok) return null;
  const data = await response.json();
  const vector = data?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length !== Number(cfg.dimensions)) return null;
  if (vector.some((n) => !Number.isFinite(n))) return null;
  return vector;
}

export async function queryEmbedding(text, { workspace, projectId, settingsVersion, embeddingConfig, timeoutMs = 35 }) {
  const cfg = embeddingConfig;
  if (!cfg?.enabled || !cfg.hash || !text?.trim() || hasCredential(text)) return { vector: null, degraded: false };
  const key = getCacheKey(workspace, projectId, settingsVersion, cfg.hash, text.trim());
  const cached = queryCache.get(key);
  const now = performance.now();
  if (cached && cached.expiresAt > now) return { vector: cached.vector, degraded: false, cached: true };
  if (cached) queryCache.delete(key);
  try {
    const vector = await requestEmbedding(text, cfg, { timeoutMs });
    if (!vector) return { vector: null, degraded: true };
    queryCache.set(key, { vector, expiresAt: now + CACHE_TTL_MS });
    if (queryCache.size > MAX_CACHE_ENTRIES) {
      const oldest = queryCache.keys().next().value;
      if (oldest) queryCache.delete(oldest);
    }
    return { vector, degraded: false };
  } catch {
    return { vector: null, degraded: true };
  }
}

export function scoreByVector(queryVec, items, cfg) {
  const scores = new Map();
  if (!queryVec || !cfg?.hash) return scores;
  for (const item of items) {
    if (!Array.isArray(item.embedding) || item.embeddingModel !== cfg.hash || item.embeddingDim !== cfg.dimensions) {
      continue;
    }
    const sim = cosineSimilarity(queryVec, item.embedding);
    if (sim > 0) scores.set(item.id, sim);
  }
  return scores;
}

export async function backfillMemoryEmbedding(client, { workspace, id, revision, hash, text, embeddingConfig }) {
  const cfg = embeddingConfig;
  if (!cfg?.enabled || !cfg.hash || !text?.trim() || hasCredential(text)) return false;
  try {
    const vector = await requestEmbedding(text, cfg, { timeoutMs: 10000 });
    if (!vector) return false;
    const { rowCount } = await client.query(
      `UPDATE p3_memories SET embedding = $4, embedding_model = $5, embedding_dim = $6, embedding_hash = $3
       WHERE workspace_id = $1 AND id = $2 AND revision = $7 AND hash = $3`,
      [workspace, id, hash, vector, cfg.hash, cfg.dimensions, revision],
    );
    return rowCount > 0;
  } catch {
    return false;
  }
}

export async function backfillEpisodeEmbedding(client, { workspace, id, revision, text, embeddingConfig }) {
  const cfg = embeddingConfig;
  if (!cfg?.enabled || !cfg.hash || !text?.trim() || hasCredential(text)) return false;
  try {
    const vector = await requestEmbedding(text, cfg, { timeoutMs: 10000 });
    if (!vector) return false;
    const hash = createHash("sha256").update(text).digest("hex");
    const { rowCount } = await client.query(
      `UPDATE memory_episodes SET embedding = $3, embedding_model = $4, embedding_dim = $5, embedding_hash = $6
       WHERE workspace_id = $1 AND id = $2 AND revision = $7`,
      [workspace, id, vector, cfg.hash, cfg.dimensions, hash, revision],
    );
    return rowCount > 0;
  } catch {
    return false;
  }
}

export async function purgeWorkspaceEmbeddings(workspace, client = database()) {
  clearEmbeddingCache(workspace);
  await client.query(
    `UPDATE p3_memories SET embedding = NULL, embedding_model = NULL, embedding_dim = NULL, embedding_hash = NULL
     WHERE workspace_id = $1 AND embedding IS NOT NULL`,
    [workspace],
  );
  await client.query(
    `UPDATE memory_episodes SET embedding = NULL, embedding_model = NULL, embedding_dim = NULL, embedding_hash = NULL
     WHERE workspace_id = $1 AND embedding IS NOT NULL`,
    [workspace],
  );
}
