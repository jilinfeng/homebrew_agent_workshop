import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";

test("evaluation meter shares a hard cap across processes and stops on quota failures", async () => {
  const dir = "test-" + randomUUID();
  const simulate = (limit, status) =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    globalThis.fetch=async()=>new Response(null,{status:${status}});
    await import("./scripts/w7/request-meter.mjs");
    await fetch("https://api.deepseek.com/chat/completions");`,
      ],
      { env: { W7_EXPERIMENT: dir, EVAL_MAX_REQUESTS: String(limit) }, stdio: "pipe" }
    );
  try {
    simulate(3, 200);
    assert.throws(() => simulate(4, 200));
    simulate(3, 200);
    simulate(3, 200);
    assert.throws(() => simulate(3, 200), /request limit/);
    await rm(".w7-runs/" + dir, { recursive: true, force: true });
    simulate(3, 429);
    assert.throws(() => simulate(3, 200), /Experiment stopped/);
  } finally {
    await rm(".w7-runs/" + dir, { recursive: true, force: true });
  }
});
