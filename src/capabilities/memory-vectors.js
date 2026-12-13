import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { hasCredential } from "./memory-extraction.js";

// Only score the already authorized, visible snapshot. The socket has no
// lookup-by-id operation and cannot supply new notes or write proposals.
export async function vectorScores(queries, notes, scope, timeout = 24) {
  const path = process.env.MEMORY_VECTOR_SOCKET;
  if (!scope || !path || !isAbsolute(path) || timeout <= 0 || !queries.length || queries.length > 30)
    return [];
  const texts = queries.map((q) => q.trim().replace(/^(?:以后|今后|请记住)/u, ""));
  if (texts.some((q) => !q || q.length > 160 || hasCredential(q))) return [];
  const eligible = notes.filter(
    (m) =>
      m.title.length <= 100 &&
      m.content.length <= 160 &&
      ![m.title, m.content, m.summary || ""].some(hasCredential)
  );
  if (!eligible.length || eligible.length > 192) return [];
  const payload =
    JSON.stringify({
      scope: createHash("sha256").update(JSON.stringify(scope)).digest("hex"),
      queries: texts,
      notes: eligible.map((m) => m.title + " " + (m.summary || m.content)),
    }) + "\n";
  if (Buffer.byteLength(payload) > 196608) return [];
  return new Promise((resolve) => {
    const socket = createConnection({ path });
    let data = "";
    function finish(scores = []) {
      clearTimeout(timer);
      socket.destroy();
      resolve(scores);
    }
    const timer = setTimeout(finish, timeout);
    socket.on("error", () => finish()).on("close", () => finish());
    socket.on("data", (chunk) => {
      data += chunk.toString("ascii");
      if (data.length > 98304) return finish();
      if (!data.includes("\n")) return;
      try {
        const matrix = JSON.parse(data);
        if (
          !Array.isArray(matrix) ||
          matrix.length !== texts.length ||
          matrix.some(
            (row) =>
              !Array.isArray(row) ||
              row.length !== eligible.length ||
              row.some((n) => !Number.isFinite(n) || Math.abs(n) > 1)
          )
        )
          return finish();
        finish(matrix.map((row) => new Map(eligible.map((m, i) => [m.id, row[i]]))));
      } catch {
        finish();
      }
    });
    socket.write(payload);
  }).catch(() => []);
}
