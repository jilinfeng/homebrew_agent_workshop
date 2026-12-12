import { createConnection } from "node:net";
import { extname } from "node:path";
import { RequestError } from "../workbench/request.js";
import { validateLocator } from "./local-source.js";
import { markdown } from "./index.js";

const issue = (key = "invalidDocument") => new RequestError(key, 400);
export const parserVersion = (path) => (extname(path).toLowerCase() === ".md" ? "md-1" : "office-1");

function request(kind, bytes, signal) {
  if (!process.env.W7_PARSER_SOCKET) throw issue("parserUnavailable");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: process.env.W7_PARSER_SOCKET, signal });
    const timer = setTimeout(() => socket.destroy(issue("parserLimit")), 68000);
    const chunks = [];
    let size = 0;
    socket.on("connect", () => {
      socket.write(kind + " " + bytes.length + "\n");
      socket.write(bytes);
    });
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > 32 * 1024 ** 2) socket.destroy(issue("parserLimit"));
      else chunks.push(chunk);
    });
    socket.on("error", (err) => reject(err instanceof RequestError ? err : issue("parserUnavailable")));
    socket.on("close", () => clearTimeout(timer));
    socket.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(issue());
      }
    });
  });
}

export function validateParsed(path, data) {
  if (["invalidDocument", "parserLimit"].includes(data?.error)) throw issue(data.error);
  const { blocks, images, coverage: c } = data ?? {};
  const pages = path.toLowerCase().endsWith(".docx") ? 0 : c?.pages;
  if (
    !Number.isInteger(pages) ||
    pages < 0 ||
    pages > 200 ||
    !Array.isArray(blocks) ||
    blocks.length > 8192 ||
    !Array.isArray(images) ||
    images.length !== pages
  )
    throw issue();
  if (
    ![c?.missing, c?.ocr, c?.uncertain].every(
      (list) => Array.isArray(list) && list.every((n) => Number.isInteger(n) && n > 0 && n <= pages)
    )
  )
    throw issue();
  let imageBytes = 0;
  for (const [i, image] of images.entries()) {
    if (
      image?.page !== i + 1 ||
      typeof image.jpeg !== "string" ||
      !image.jpeg.startsWith("/9j/") ||
      !/^[A-Za-z0-9+/]+=*$/u.test(image.jpeg)
    )
      throw issue();
    imageBytes += Buffer.byteLength(image.jpeg, "base64");
    if (imageBytes > 16 * 1024 ** 2) throw issue("parserLimit");
  }
  const seen = new Set(c.missing);
  for (const b of blocks) {
    validateLocator(path, b?.locator);
    const l = b.locator;
    if (
      typeof b.body !== "string" ||
      typeof b.heading !== "string" ||
      b.body.length > 65536 ||
      b.heading.length > 300 ||
      (b.body + b.heading).includes("\0") ||
      l.paragraph > c.paragraphs ||
      l.table > c.tables ||
      (l.page ?? l.slide) > pages
    )
      throw issue();
    seen.add(l.page ?? l.slide);
  }
  for (let n = 1; n <= pages; n++) if (!seen.has(n)) throw issue();
  return {
    title: path.split("/").at(-1),
    blocks,
    images,
    imageBytes,
    coverage: c,
    issue: c.missing.length || c.uncertain.length || c.unreadImages ? "partialCoverage" : null,
  };
}

export async function parseFile(bytes, path, signal) {
  const kind = extname(path).toLowerCase().slice(1);
  if (kind === "md") return markdown(bytes, path);
  if (kind === "doc" || kind === "ppt") throw issue("convertLegacy");
  if (!["docx", "pptx", "pdf"].includes(kind)) throw issue("unsupported");
  return validateParsed(path, await request(kind, bytes, signal));
}
