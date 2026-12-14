// Offline only. Feed synthetic notes to both production planners. Do not
// read provider credentials, send prompts, or mutate the previous ledger.
import assert from "node:assert/strict";
import { modelProfile } from "../../src/agent-runtime/pi-session.js";
import { prepareBasic, prepareSemantic } from "../../src/capabilities/memory-organizer.js";
import { pilot } from "../memory-cases.mjs";
const p7 = process.argv.includes("--p7");
const separate = p7 || process.argv.includes("--p65");
const { holdout, holdoutFingerprint } = p7 ? await import("./p7.mjs") : separate ? await import("./p65.mjs") : await import("../p2/p45.mjs");

globalThis.fetch = async () => {
  throw Error("Offline estimate only");
};
assert.notEqual(process.env.MEMORY_EXPAND_BATCH, "1", "Use default batches");
const profile = modelProfile("deepseek", {}, "off");
assert.equal(profile.id, "deepseek-flash");
async function calls(samples, prepare) {
  let count = 0;
  for (const s of samples) {
    const inputs = s.prompts.map((prompt, i) => ({
      prompt,
      created_at: new Date(i),
      run_id: i,
      session_id: i,
      aged: true,
    }));
    const notes = s.notes.map((n, i) => ({
      id: String(i),
      sourceRun: true,
      locked: false,
      revision: 1,
      kind: s.project ? "decision" : "preference",
      ...n,
    }));
    const plan = await prepare(
      { query: async () => {} },
      s.project,
      inputs,
      notes,
      new Map(),
      () => {},
      "deepseek",
      profile
    );
    if (plan) count++;
  }
  return count;
}
async function stage(samples, questions, batchCalls) {
  const basic = await calls(samples, prepareBasic);
  const semantic = await calls(samples, prepareSemantic);
  const chat = 2 * questions;
  return {
    samples: samples.length,
    basic,
    semantic,
    chat,
    batchCalls,
    base: basic + semantic + chat + batchCalls,
  };
}
const preflight = await stage(pilot, 10, 0);
const main = await stage(holdout, holdout.filter((s) => s.query).length + 20, 4);
const base = preflight.base + main.base;
// RMB per million tokens, no cache discount. Recheck provider pricing
// before a live run. The pilot is included in the full experiment.
function estimate(requests, input, output) {
  const peak = (2 * input + 8 * output) / 1e6;
  return { requests, input, output, offPeakCNY: peak / 2, peakCNY: peak };
}
function scenario(extra, inputPerChat, outputPerChat) {
  const chats = preflight.chat + main.chat + main.batchCalls + extra;
  // Explicit planning allowances for organizer input/output, to be
  // recalibrated using the preflight ledger before the main comparison.
  return estimate(base + extra, 40000 + chats * inputPerChat, 10000 + chats * outputPerChat);
}
const pilotCap = estimate(60, 250000, 25000);
const totalCap = estimate(separate ? 600 : 480, 2500000, 250000);
assert.ok(preflight.base <= pilotCap.requests && base <= totalCap.requests);
console.log(
  JSON.stringify(
    {
      model: profile.id,
      holdoutFingerprint,
      preflight,
      main,
      base,
      extraCapacity: totalCap.requests - base,
      low: scenario(0, 3000, 200),
      high: scenario(120, 5000, 400),
      pilotCap,
      totalCap,
    },
    null,
    2
  )
);
