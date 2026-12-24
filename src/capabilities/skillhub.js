import { get } from "node:https";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { fromBufferPromise } from "yauzl";
import { valid } from "semver";
import { publicAddress } from "../public-address.js";
import { RequestError } from "../workbench/request.js";
import { parseSkill, importSkill } from "./skills.js";

const origin = "https://api.skillhub.cn";
const storage = "https://skillhub-1388575217.cos.accelerate.myqcloud.com";
const limit = 1 << 20;
const slugPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;

function fail(code = "hubUnavailable", status = 502) {
  throw new RequestError(code, status);
}

async function read(stream, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.length) > max) fail("hubTooLarge", 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function request(path, download = false) {
  let url = new URL(path, origin);
  const signal = AbortSignal.timeout(10000);
  try {
    for (let hop = 0; hop <= 2; hop++) {
      if (url.username || url.password || url.origin !== (hop ? storage : origin)) fail();
      const response = await new Promise((resolve, reject) => {
        get(url, { agent: false, family: 4, lookup: publicAddress, signal }, resolve).on("error", reject);
      });
      if (response.statusCode === 200) {
        const data = await read(response, download ? limit : 2 * limit);
        return download ? data : JSON.parse(data);
      }
      response.destroy();
      if (!download || ![301, 302, 303, 307, 308].includes(response.statusCode) || !response.headers.location) fail();
      url = new URL(response.headers.location, url);
    }
    fail();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    fail();
  }
}

const text = value => typeof value === "string" ? value.slice(0, 1600) : "";

export async function browseHub(params, slug) {
  if (slug !== undefined) {
    if (typeof slug !== "string" || !slugPattern.test(slug)) fail("invalidSkill", 400);
    const data = await request("/api/v1/skills/" + slug);
    if (data?.skill?.slug !== slug || !text(data.latestVersion?.version)) fail();
    return {
      slug, name: text(data.skill.displayName) || slug, version: data.latestVersion.version,
      owner: text(data.owner?.displayName || data.owner?.handle),
      description: text(data.skill.summary_zh || data.skill.summary),
    };
  }
  const keyword = params.get("keyword")?.trim() ?? "";
  const page = Number(params.get("page") ?? 1);
  if (keyword.length > 100 || !Number.isSafeInteger(page) || page < 1 || page > 10000) fail("invalidSkill", 400);
  const { data } = await request("/api/skills?" + new URLSearchParams({ keyword, page, pageSize: 20 })) ?? {};
  if (!Array.isArray(data?.skills) || !Number.isSafeInteger(data.total)) fail();
  return {
    page, more: page * 20 < data.total,
    skills: data.skills.filter(row => slugPattern.test(text(row?.slug))).slice(0, 20).map(row => ({
      slug: row.slug, name: text(row.name) || row.slug, description: text(row.description_zh || row.description),
    })),
  };
}

export async function unpackSkill(bytes, slug, version) {
  let zip;
  try {
    if (bytes.length > limit) fail("hubTooLarge", 413);
    zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
    if (zip.entryCount > 64) fail("hubTooLarge", 413);
    const files = new Map();
    const seen = new Set();
    let remaining = limit;
    for await (const entry of zip.eachEntry()) {
      const path = entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      const directory = path.endsWith("/");
      if (seen.has(path) || entry.isEncrypted() || (mode && mode !== (directory ? 0o040000 : 0o100000)) ||
          path.split("/").some(part => part === "." || part === "..")) fail("hubInvalid", 422);
      seen.add(path);
      if (directory && /^(assets|references)\//.test(path) && !entry.uncompressedSize) continue;
      if (path !== "SKILL.md" && path !== "_meta.json" && !/^(assets|references)\//.test(path)) fail("hubUnsupported", 422);
      const max = Math.min(remaining, path === "SKILL.md" ? 24000 : 64000);
      if (entry.uncompressedSize > max) fail("hubTooLarge", 413);
      const content = await read(await zip.openReadStreamPromise(entry), max);
      remaining -= content.length;
      if (content.length !== entry.uncompressedSize || crc32(content) !== entry.crc32) fail("hubInvalid", 422);
      if (path === "_meta.json") continue;
      if (content.includes(0)) fail("hubUnsupported", 422);
      new TextDecoder("utf-8", { fatal: true }).decode(content);
      files.set(path, content);
    }
    const paths = [...files.keys()].sort();
    const input = {
      markdown: files.get("SKILL.md")?.toString("utf8"), version, keywords: [],
      attachments: paths.filter(path => path !== "SKILL.md").map(path => ({ path, data: files.get(path).toString("base64") })),
    };
    const { name, description, frontmatter } = parseSkill(input);
    const metadata = frontmatter.metadata;
    const requirements = [frontmatter.requires, metadata?.requires, metadata?.openclaw?.requires, metadata?.clawdbot?.requires];
    if (requirements.some(item => item?.bins?.length || item?.anyBins?.length || item?.env?.length || item?.config?.length)) {
      fail("hubDependency", 422);
    }
    const digest = createHash("sha256").update(JSON.stringify([slug, input])).digest("hex");
    return { input, preview: { name, description, slug, version, digest, markdown: input.markdown,
      files: input.attachments.map(item => item.path) } };
  } catch (error) {
    if (error instanceof RequestError) throw error;
    fail("hubInvalid", 422);
  } finally {
    zip?.close();
  }
}

export async function hubPackage(workspaceId, body, install) {
  const { slug, version, digest } = body ?? {};
  if (typeof slug !== "string" || !slugPattern.test(slug) || typeof version !== "string" ||
      version.length > 40 || !valid(version) || (install && !/^[a-f0-9]{64}$/.test(digest))) fail("invalidSkill", 400);
  const bytes = await request("/api/v1/download?" + new URLSearchParams({ slug, version }), true);
  const { input, preview } = await unpackSkill(bytes, slug, version);
  if (!install) return preview;
  if (digest !== preview.digest) fail("hubChanged", 409);
  return importSkill(workspaceId, input, { slug, digest });
}
