import test from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../scripts/analyze-progress.mjs";

test("progress analysis isolates segments, tree changes and sandbox failures", async () => {
  const tool = (turn, fields) => ({ kind: "tool", tool: "bash", action: 1, result: 2, turn, outcome: "ok", ...fields });
  const events = [
    tool(1), tool(2, { segment: "b" }), tool(2), tool(2), tool(3),
    { kind: "beforeBash", changed: true }, tool(4), tool(5, { changed: true }),
    tool(6, { result: 3 }), tool(7, { sandboxFailure: "commandTimeout" }),
    { kind: "model", tokens: 200 }, { kind: "model" }, { kind: "model", segment: "b", tokens: 10 },
  ];
  const lines = events.map(e => JSON.stringify({ event: "agentProgress", segment: "a", ...e }));
  assert.deepEqual(await analyze(lines), { segments: 2, toolSegments: 2, repeatedSegments: 1, repeatedCalls: 2,
    failedSandboxes: 1, requestsAfterFailure: 2, tokensAfterFailure: 200, missingUsage: 1 });
});
