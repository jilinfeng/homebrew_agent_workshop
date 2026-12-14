import { createConnection } from "node:net";
import { isAbsolute } from "node:path";

// One bounded newline-delimited JSON reply per request. The timeout covers
// connect and inference together. An unavailable optional model yields no scores.
export async function localScores(path, payload, timeout, limit) {
  if (!path || !isAbsolute(path) || timeout <= 0) return [];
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
      data += chunk.toString("utf8");
      if (data.length > limit) return finish();
      if (!data.includes("\n")) return;
      try {
        const rows = JSON.parse(data);
        finish(Array.isArray(rows) ? rows : []);
      } catch {
        finish();
      }
    });
    socket.write(payload);
  }).catch(() => []);
}
