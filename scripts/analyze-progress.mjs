import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

// Equality IDs belong to one worker segment. Never print IDs or payloads.
export async function analyze(lines) {
  const segments = new Map();
  const stats = { segments: 0, toolSegments: 0, repeatedSegments: 0, repeatedCalls: 0,
    failedSandboxes: 0, requestsAfterFailure: 0, tokensAfterFailure: 0, missingUsage: 0 };
  for await (const line of lines) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (e.event !== "agentProgress" || !e.segment) continue;
    let s = segments.get(e.segment);
    if (!s) {
      s = {};
      segments.set(e.segment, s);
      stats.segments++;
    }
    if (e.sandboxFailure && !s.failed) {
      stats.failedSandboxes++;
      s.failed = true;
    }
    // Includes the permitted final answer. These tokens are not all avoidable.
    if (s.failed && e.kind === "model") {
      stats.requestsAfterFailure++;
      if (Number.isSafeInteger(e.tokens)) stats.tokensAfterFailure += e.tokens;
      else stats.missingUsage++;
    }
    if (e.kind === "beforeBash" && e.changed) s.previous = undefined;
    if (e.kind !== "tool") continue;
    if (!s.tools) stats.toolSegments++;
    s.tools = true;
    const p = s.previous;
    s.previous = undefined;
    if (s.failed || !e.action || !e.result || !["ok", "nonzero", "error"].includes(e.outcome)) continue;
    if (p && !e.changed && p.turn + 1 === e.turn && p.tool === e.tool &&
        p.action === e.action && p.result === e.result && p.outcome === e.outcome) {
      stats.repeatedCalls++;
      if (!s.repeated) stats.repeatedSegments++;
      s.repeated = true;
    }
    s.previous = e;
  }
  return stats;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await analyze(createInterface({ input: process.stdin }))));
}
