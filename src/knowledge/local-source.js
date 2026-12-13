import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inDirectory, projectPath, readProjectBytes } from "../workbench/projects/files.js";
import { workspaceUploadBytes } from "../workbench/workspaces/files.js";
import { RequestError } from "../workbench/request.js";

const formats = new Map([
  [".md", ["lines"]],
  [".docx", ["paragraph", "cell"]],
  [".doc", ["paragraph", "cell"]],
  [".pdf", ["page"]],
  [".pptx", ["slide", "object", "notes"]],
  [".ppt", ["slide", "object", "notes"]]
]);

const coordinates = {
  lines: ["start", "end"],
  paragraph: ["paragraph"],
  cell: ["table", "row", "column"],
  page: ["page"],
  slide: ["slide"],
  object: ["slide", "object"],
  notes: ["slide"]
};

// Coordinates are one-based. A PDF box uses normalized left, top, right, bottom.
export function validateLocator(path, locator) {
  const invalid = () => { throw new RequestError("invalidKnowledgeLocator", 400); };
  if (!formats.get(extname(path).toLowerCase())?.includes(locator?.kind)) invalid();
  const fields = coordinates[locator.kind];
  const allowed = new Set(["kind", ...fields]);
  if (locator.kind === "page" && Object.hasOwn(locator, "box")) {
    allowed.add("box");
    const { box } = locator;
    if (!Array.isArray(box) || box.length !== 4 ||
      !box.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
      !(box[0] < box[2] && box[1] < box[3])) invalid();
  }
  if (Object.keys(locator).some((field) => !allowed.has(field)) ||
    fields.some((field) => !Number.isSafeInteger(locator[field]) || locator[field] < 1) ||
    (locator.kind === "lines" && locator.start > locator.end)) invalid();
}

function unavailable() {
  return new RequestError("knowledgeSourceUnavailable", 404);
}

export function fileIdentity(stat) {
  if (!stat.isFile() || stat.nlink !== 1n) throw unavailable();
  return [stat.dev, stat.ino, stat.ctimeNs].join(":");
}

// resolve() is a server-side lookup bound to the current actor and document.
// It returns null on denial. Never build this record from a model or client path.
async function current(resolve) {
  const row = await resolve();
  if (!row) throw unavailable();
  const { root, rootId, workspaceId, projectId, collectionId, documentId, revisionId, accessVersion, path } = row;
  const ids = [rootId, workspaceId, collectionId, documentId, revisionId];
  if (projectId !== null) ids.push(projectId);
  if (ids.some((id) => typeof id !== "string" || !id.trim()) || !isAbsolute(root) ||
      !Number.isSafeInteger(accessVersion) || accessVersion < 1) throw unavailable();
  const parts = projectPath(path);
  if (!formats.has(extname(path).toLowerCase()) ||
      parts.some((part) => part.startsWith(".") || part.startsWith("~"))) throw unavailable();
  const leaf = parts.pop();
  const identity = await inDirectory(root, parts, async (parent) => {
    const stat = await lstat(join(parent, leaf), { bigint: true });
    return fileIdentity(stat);
  });
  return { root, version: { workspaceId, projectId, collectionId, rootId, documentId, revisionId,
    accessVersion, path, identity } };
}

// Capture bytes and version together. The absolute root never leaves this adapter.
export async function snapshotLocalSource(resolve) {
  try {
    const before = await current(resolve);
    const bytes = await readProjectBytes(before.root, before.version.path, workspaceUploadBytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (!isDeepStrictEqual(before, await current(resolve))) throw unavailable();
    return { bytes, version: { ...before.version, sha256 } };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(error.code)) throw unavailable();
    throw error;
  }
}

// reference is a stored block, not a user-supplied locator. Binary coordinates
// must have been verified against the parser output when the block was built.
export async function openLocalBlock(resolve, { version, locator }) {
  const current = await snapshotLocalSource(resolve);
  if (!isDeepStrictEqual(current.version, version)) throw unavailable();
  validateLocator(version.path, locator);
  if (locator.kind === "lines") {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(current.bytes);
    const lines = text.split(/\r\n?|\n/u);
    if (lines.at(-1) === "") lines.pop();
    if (locator.end > lines.length || text.includes("\0")) throw unavailable();
    return { locator, text: lines.slice(locator.start - 1, locator.end).join("\n") };
  }
  return { locator, bytes: current.bytes };
}
