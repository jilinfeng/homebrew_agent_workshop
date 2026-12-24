import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";

const limit = 256 * 1024;

// Caller resolves the path under the same directory policy as read.
// Never execute submitted code or treat syntactic validity as task success.
export function deliveryChecker() {
  const versions = new Map();
  return async function check(resolve, logicalPath) {
    let handle;
    try {
      const path = await resolve();
      const key = logicalPath ?? path;
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error("Unsupported delivery file");
      if (info.size > limit) {
        versions.delete(key);
        return { status: "unchecked", bytes: info.size };
      }
      const buffer = Buffer.alloc(info.size + 1);
      let n = 0;
      while (n < buffer.length) {
        const { bytesRead } = await handle.read(buffer, n, buffer.length - n, n);
        if (!bytesRead) break;
        n += bytesRead;
      }
      if (n !== info.size) throw new Error("File changed during check");
      const data = buffer.subarray(0, n);
      const version = createHash("sha256").update(data).digest("hex");
      const prior = versions.get(key);
      if (prior || versions.size < 256) versions.set(key, version);
      const result = { bytes: n, changed: prior ? prior !== version : undefined };
      if (!n) return { ...result, status: "empty" };
      const format = /\.(jsonl|json)$/i.exec(path)?.[1].toLowerCase();
      if (!format) return { ...result, status: "present" };
      let line;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        if (format === "json") JSON.parse(text);
        else {
          const rows = text.replace(/\n$/, "").split("\n");
          for (let i = 0; i < rows.length; i++) {
            line = i + 1;
            JSON.parse(rows[i]);
          }
          result.rows = rows.length;
        }
        return { ...result, status: "parsed", format };
      } catch {
        return { ...result, status: "invalid", format, line };
      }
    } catch (error) {
      if (error.code === "ENOENT") return { status: "missing" };
      throw error;
    } finally {
      await handle?.close();
    }
  };
}
