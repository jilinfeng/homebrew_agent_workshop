import { matchSkills } from "../skill-match.js";
export { matchesPhrase } from "../skill-match.js";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { gt } from "semver";
import { Type } from "typebox";
import { RequestError, uuid } from "../workbench/request.js";
import { database, transaction } from "../database/client.js";
import { runtimeConfig } from "../config/runtime.js";

const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const pathPattern = /^(references|assets|scripts)(?:\/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)+$/u;
const versionPattern = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/;
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalidSkill() { return new RequestError("invalidSkill", 400); }

function checkedKeywords(words) {
  if (!Array.isArray(words) || words.length > 12) throw invalidSkill();
  return [...new Set(words.map((keyword) => {
    if (typeof keyword !== "string" || keyword.includes("\0") || keyword.length > 50 || !/[\p{L}\p{N}]{2}/u.test(keyword)) throw invalidSkill();
    return keyword.trim().normalize("NFKC").toLowerCase();
  }))];
}

function checkPackage(input) {
  if (typeof input?.markdown !== "string" || Buffer.byteLength(input.markdown) > 24000 ||
      input.markdown.includes("\0") || typeof input.version !== "string" || !versionPattern.test(input.version) ||
      !Array.isArray(input.attachments) || input.attachments.length > 16) throw invalidSkill();

  const keywords = checkedKeywords(input.keywords);
  const attachments = Object.create(null);
  let totalBytes = 0;
  for (const { path, data } of input.attachments.map((file) => file || {})) {
    if (typeof path !== "string" || path.length > 180 || !pathPattern.test(path) ||
        Object.hasOwn(attachments, path) || typeof data !== "string" || data.length > 86000 ||
        !base64Pattern.test(data)) throw invalidSkill();
    const bytes = Buffer.from(data, "base64");
    totalBytes += bytes.length;
    if (bytes.length > 64000 || totalBytes > 256000) throw invalidSkill();
    attachments[path] = data;
  }
  return { markdown: input.markdown, version: input.version, keywords, attachments };
}

export function parseSkill(input) {
  const { markdown, version, keywords, attachments } = checkPackage(input);
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(markdown) || !/\r?\n---[ \t]*(?:\r?\n|$)/.test(markdown)) throw invalidSkill();
  let parsed;
  try {
    parsed = parseFrontmatter(markdown);
  } catch {
    throw invalidSkill();
  }
  const { frontmatter, body: instructions } = parsed;
  const { name, description, "disable-model-invocation": manualOnly = false } = frontmatter || {};
  if (typeof name !== "string" || name.length > 64 || !namePattern.test(name) ||
      typeof description !== "string" || !description.trim() || description.length > 1024 ||
      typeof manualOnly !== "boolean" || !instructions.trim()) throw invalidSkill();

  return { name, version, description, instructions, keywords, manualOnly, attachments, frontmatter };
}

export async function importSkill(workspaceId, input, hub = null) {
  const { name, version, description, instructions, keywords, manualOnly, attachments } = parseSkill(input);
  const slug = hub?.slug ?? null;
  return transaction(database(), async (client) => {
    await client.query("INSERT INTO p3_skills(workspace_id, name, hub_slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [workspaceId, name, slug]);
    // Serialize installs and upgrades on the same workspace skill, including manual imports.
    const { rows: [current] } = await client.query(
      "SELECT hub_slug, uninstalled FROM p3_skills WHERE workspace_id=$1 AND name=$2 FOR UPDATE", [workspaceId, name]);
    if (!current || current.hub_slug !== slug) throw new RequestError("skillSourceConflict", 409);
    if (hub) {
      const { rows: [previous] } = await client.query(
        "SELECT id, hub_digest FROM p3_skill_versions WHERE workspace_id=$1 AND name=$2 AND version=$3",
        [workspaceId, name, version]);
      if (previous && previous.hub_digest !== hub.digest) throw new RequestError("versionExists", 409);
      if (!previous) {
        const { rows: [latest] } = await client.query(
          "SELECT version FROM p3_skill_versions WHERE workspace_id=$1 AND name=$2 ORDER BY created_at DESC, id DESC LIMIT 1",
          [workspaceId, name]);
        if (latest && !gt(version, latest.version)) throw new RequestError("hubChanged", 409);
      }
      if (current.uninstalled) await client.query(
        "UPDATE p3_skills SET uninstalled=false, enabled=true WHERE workspace_id=$1 AND name=$2", [workspaceId, name]);
      if (previous) return { id: previous.id };
    }
    const { rows: [saved] } = await client.query(`
      INSERT INTO p3_skill_versions(workspace_id, name, version, description, instructions, keywords, manual_only, attachments, hub_digest, auto_match)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING RETURNING id
    `, [workspaceId, name, version, description, instructions, keywords, manualOnly, attachments, hub?.digest ?? null, !hub && !manualOnly]);
    if (!saved) throw new RequestError("versionExists", 409);
    return saved;
  });
}

export async function listSkills(workspaceId, config) {
  const { rows } = await database().query(`
    SELECT v.id, v.name, v.version, v.description, v.keywords, v.manual_only AS "manualLocked", NOT v.auto_match AS "manualOnly",
      v.text_summary AS "textSummary", s.enabled, s.hub_slug AS "hubSlug",
      ARRAY(SELECT jsonb_object_keys(v.attachments) ORDER BY 1) AS attachments
    FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 AND NOT s.uninstalled ORDER BY v.name, v.created_at DESC, v.id DESC
  `, [workspaceId]);
  return config ? rows.map((skill) => ({ ...skill, enabled: skill.enabled && skillAllowed(config, skill) })) : rows;
}

function skillAllowed(config, { id, name }) {
  const selected = config.skillPins[name];
  return config.capabilities.skills && (selected === undefined || selected === id);
}

export async function toggleSkill(workspaceId, name, enabled) {
  if (!namePattern.test(name) || typeof enabled !== "boolean") throw invalidSkill();
  const { rowCount } = await database().query("UPDATE p3_skills SET enabled = $3 WHERE workspace_id = $1 AND name = $2 AND NOT uninstalled",
    [workspaceId, name, enabled]);
  if (!rowCount) throw new RequestError("notFound", 404);
}

export async function uninstallSkill(workspaceId, name) {
  const { rowCount } = await database().query(
    "UPDATE p3_skills SET enabled=false, uninstalled=true WHERE workspace_id=$1 AND name=$2 AND hub_slug IS NOT NULL",
    [workspaceId, name]);
  if (!rowCount) throw new RequestError("notFound", 404);
}

export async function checkedSkillVersion(client, workspaceId, value, config) {
  if (value == null) return null;
  if (typeof value !== "string" || !uuid.test(value)) throw invalidSkill();
  const { rows: [skill] } = await client.query(`
    SELECT v.id, v.name FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 AND v.id = $2 AND s.enabled
  `, [workspaceId, value]);
  if (!skill || (config && !skillAllowed(config, skill))) throw new RequestError("skillUnavailable", 404);
  return value.toLowerCase();
}

export async function configureSkillUse(workspaceId, id, input) {
  if (typeof input?.automatic !== "boolean" || typeof input.textSummary !== "boolean") throw invalidSkill();
  const keywords = checkedKeywords(input.keywords);
  const { rowCount } = await database().query(`
    UPDATE p3_skill_versions v SET keywords=$3, auto_match=$4, text_summary=$5
    FROM p3_skills s WHERE v.workspace_id=$1 AND v.id=$2 AND s.workspace_id=v.workspace_id AND s.name=v.name
      AND NOT s.uninstalled AND NOT (v.manual_only AND $4)
  `, [workspaceId, id, keywords, input.automatic, input.textSummary]);
  if (!rowCount) throw new RequestError("skillUnavailable", 404);
}

export async function selectSkill(workspaceId, topic, versionId, config) {
  const pool = database();
  if (config && !config.capabilities.skills) {
    if (versionId) throw new RequestError("skillUnavailable", 404);
    return undefined;
  }
  let selectedId = versionId;
  if (!selectedId) {
    const { rows } = await pool.query(`
      SELECT DISTINCT ON (v.name) v.id, v.name, v.keywords, NOT v.auto_match AS "manualOnly"
      FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
      WHERE v.workspace_id = $1 AND s.enabled
        AND ($2::jsonb->v.name IS NULL OR $2::jsonb->v.name = to_jsonb(v.id))
      ORDER BY v.name, v.created_at DESC, v.id DESC
    `, [workspaceId, JSON.stringify(config?.skillPins ?? {})]);
    const matches = matchSkills(topic, rows);
    if (matches.length === 1) selectedId = matches[0].id;
    if (!selectedId) return undefined;
  }

  const { rows: [skill] } = await pool.query(`
    SELECT v.id, v.name, v.version, v.description, v.instructions, v.text_summary AS "textSummary",
      ARRAY(SELECT jsonb_object_keys(v.attachments) ORDER BY 1) AS attachments
    FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 AND v.id = $2 AND s.enabled
  `, [workspaceId, selectedId]);
  if ((!skill || (config && !skillAllowed(config, skill))) && versionId) throw new RequestError("skillUnavailable", 404);
  return skill;
}

export async function authorizeSkillSummary(workspaceId, id) {
  const config = await runtimeConfig();
  const { rows: [skill] } = await database().query(`
    SELECT v.id, v.name FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id=$1 AND v.id=$2 AND s.enabled AND v.text_summary
  `, [workspaceId, id]);
  if (!skill || !skillAllowed(config, skill)) throw new RequestError("skillUnavailable", 403);
}

export async function skillAttachment(workspaceId, id, path, { requireEnabled = false } = {}) {
  if (!uuid.test(id) || typeof path !== "string" || path.length > 180 || !pathPattern.test(path)) {
    throw new RequestError("notFound", 404);
  }
  const { rows: [file] } = await database().query(`
    SELECT v.attachments ->> $3 AS data FROM p3_skill_versions v JOIN p3_skills s USING(workspace_id, name)
    WHERE v.workspace_id = $1 AND v.id = $2 AND NOT s.uninstalled AND (NOT $4 OR s.enabled)
  `, [workspaceId, id, path, requireEnabled]);
  if (file?.data == null) throw new RequestError("notFound", 404);
  return Buffer.from(file.data, "base64");
}

export function attachmentTools(workspaceId, skill, config) {
  if (!skill?.attachments.some((path) => !path.startsWith("scripts/"))) return [];
  return [{
    name: "read_skill_attachment",
    label: "Read skill attachment",
    description: "Read a UTF-8 reference or asset from the selected skill version by its exact registered path.",
    parameters: Type.Object({ path: Type.String({ maxLength: 180 }) }),
    async execute(_id, { path }) {
      let text = "This attachment is unavailable or is not a UTF-8 reference or asset.";
      if (config && !skillAllowed(await runtimeConfig(), skill)) return { content: [{ type: "text", text }] };
      if (typeof path === "string" && !path.startsWith("scripts/")) {
        try {
          const decoded = textDecoder.decode(await skillAttachment(workspaceId, skill.id, path, { requireEnabled: true }));
          if (!decoded.includes("\0")) text = decoded.slice(0, 16000);
        } catch (error) {
          if (!(error instanceof RequestError || error instanceof TypeError)) throw error;
        }
      }
      return { content: [{ type: "text", text }] };
    },
  }];
}
