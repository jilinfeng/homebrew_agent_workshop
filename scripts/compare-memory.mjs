// Default to offline planning. A live run only accepts the checked-in fixtures.
// Queue writes are discarded. This measures candidates, not committed DB writes.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { modelProfile } from "../src/agent-runtime/pi-session.js";
import { prepareBasic, prepareSemantic } from "../src/capabilities/memory-organizer.js";
import { selectedEvidence } from "../src/capabilities/memory-extraction.js";
import { semanticActions } from "../src/capabilities/memory-semantic.js";
import { parseClaim } from "../src/capabilities/memory-claims.js";
import { cases, pilot } from "./memory-cases.mjs";

const [mode = "plan", set = "full", dir, calls, tokens] = process.argv.slice(2);
if (!["plan", "deepseek", "score"].includes(mode) || !["pilot", "full"].includes(set)) throw Error("invalid mode");
if (process.env.MEMORY_EXPAND_BATCH === "1") throw Error("Use the default batch size for both arms");
const profile = modelProfile("deepseek", {}, "off");
const samples = set === "pilot" ? pilot : cases;
const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const tasks = [];
for (const [id, sample] of samples.entries()) {
  for (const [arm, prepare] of Object.entries({ basic: prepareBasic, semantic: prepareSemantic })) {
    const local = [];
    const inputs = sample.prompts.map((prompt, i) => ({
      prompt,
      created_at: new Date(i),
      run_id: i,
      session_id: i,
      aged: true,
    }));
    const plan = await prepare(
      { query: async () => {} },
      sample.project,
      inputs,
      sample.notes,
      new Map(),
      (entry) => local.push(entry),
      "deepseek",
      profile
    );
    const hash = digest([sample, arm, plan?.body]);
    tasks.push({ id, sample, arm, plan, hash, local });
  }
}
const manifest = {
  set,
  model: profile.id,
  hash: digest(tasks.map((t) => t.hash)),
  samples: samples.length,
  calls: tasks.filter((t) => t.plan).length,
};
console.log(JSON.stringify(manifest));
if (mode === "plan") process.exit(0);
const save = (file, data) => writeFile(join(dir, file), JSON.stringify(data), { flag: "wx", mode: 0o600 });
const load = async (file) => JSON.parse(await readFile(join(dir, file), "utf8"));
if (mode === "deepseek") {
  if (
    !process.env.DEEPSEEK_API_KEY ||
    !Number.isSafeInteger(+calls) ||
    +calls < manifest.calls ||
    !Number.isSafeInteger(+tokens) ||
    +tokens < 1 ||
    !dir
  )
    throw Error("require key, new directory, call and token limits");
  await mkdir(dir, { mode: 0o700 });
  await save("manifest.json", manifest);
} else if (digest(await load("manifest.json")) !== digest(manifest)) throw Error("fixture/request mismatch");

let used = 0;
async function capture(plan, file) {
  if (mode === "score") return load(file);
  if (used + Buffer.byteLength(plan.body) + JSON.parse(plan.body).max_tokens + 256 > Number(tokens))
    throw Error("token budget");
  const started = Date.now();
  await save(file + ".started", started);
  const response = await fetch(profile.baseUrl + "/chat/completions", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(45000),
    body: plan.body,
    headers: { Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY, "Content-Type": "application/json" },
  });
  if (!response.ok) throw Error("provider status " + response.status);
  const data = await response.json();
  const result = { choice: data.choices?.[0], tokens: data.usage?.total_tokens, ms: Date.now() - started };
  await save(file, result);
  return result;
}

const scores = {};
const latencies = { basic: [], semantic: [] };
const structuredMatches = [];
const misses = { basic: {}, semantic: {} };
for (const { id, arm, sample, local, plan } of tasks) {
  const { group, notes } = sample;
  const positive = !["IGNORE", "CONFLICT"].includes(group);
  const expected = group === "DISTINCT" ? "ADD" : group;
  const old = notes.find((n) => n.id === "expected");
  const s = (scores[arm + "_" + group] ??= {
    n: 0,
    calls: 0,
    tokens: 0,
    target: 0,
    correct: 0,
    wrong: 0,
    missed: 0,
    invalid: 0,
    skipped: 0,
  });
  s.n++;
  const writes = [...local];
  let matched = false;
  let reason = "filteredBeforeModel";
  if (plan) {
    const result = await capture(plan, arm + "-" + id + ".json");
    if (!Number.isSafeInteger(result.tokens) || result.tokens < 1) throw Error("unknown token usage");
    used += result.tokens;
    if (mode === "deepseek" && used > +tokens) throw Error("token budget");
    latencies[arm].push(result.ms);
    s.tokens += result.tokens;
    s.calls++;
    const diagnostics = { reasons: new Set() };
    reason = "notSelected";
    try {
      if (arm === "semantic") {
        const accepted = semanticActions(result.choice, plan, diagnostics);
        reason = "differentActionOrTarget";
        const actions = JSON.parse(result.choice.message.content).actions;
        const target = plan.catalog.findIndex((m) => m.note.id === "expected") + 1;
        if (
          target &&
          actions.length === 1 &&
          actions[0].op === expected &&
          actions[0].target === "M" + target &&
          JSON.stringify(actions[0].refs) === '["S1"]' &&
          result.choice.finish_reason === "stop"
        ) {
          matched = true;
          s.target++;
          reason = "rejectedByValidator";
        }
        const shown = plan.catalog[target - 1];
        if (["REINFORCE", "UPDATE"].includes(expected) && (!shown?.full || shown.readonly))
          reason = "targetUnavailable";
        else if (reason === "rejectedByValidator" && diagnostics.reasons.size)
          reason = [...diagnostics.reasons][0];
        writes.push(...accepted);
      } else writes.push(...selectedEvidence(result.choice.message.content, plan.batch));
    } catch {
      reason = "invalidResponse";
      s.invalid++;
    }
    s.skipped += diagnostics.skipped ?? 0;
  }
  const [entry] = writes;
  const ok =
    positive &&
    writes.length === 1 &&
    (expected === "ADD"
      ? !entry.id
      : entry.id === old.id &&
        (expected === "UPDATE" ? entry.content === sample.prompts[0] : entry.content === old.content));
  if (ok) {
    s.correct++;
    if (arm === "semantic" && expected === "REINFORCE" && matched &&
        parseClaim(old.content)?.structured) structuredMatches.push(id + 1);
  } else {
    s.wrong += writes.length;
    if (positive) {
      s.missed++;
      if (writes.length) reason = "wrongCandidate";
      (misses[arm][reason] ??= []).push(id + 1);
    }
  }
}
console.table(scores);
for (const [arm, times] of Object.entries(latencies)) {
  const groups = Object.entries(scores)
    .filter(([name]) => name.startsWith(arm + "_"))
    .map(([, s]) => s);
  const sum = (field) => groups.reduce((n, s) => n + s[field], 0);
  const correct = sum("correct"),
    wrong = sum("wrong"),
    positives = correct + sum("missed");
  const reinforce = scores[arm + "_REINFORCE"];
  times.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      arm,
      correct,
      wrong,
      positives,
      invalid: sum("invalid"),
      calls: sum("calls"),
      tokens: sum("tokens"),
      precision: correct + wrong ? correct / (correct + wrong) : null,
      recall: correct / positives,
      matched: reinforce?.target,
      validatedMatches: reinforce?.correct,
      structuredMatches: arm === "semantic" ? structuredMatches : undefined,
      missedCases: misses[arm],
      targets: reinforce?.n,
      p95ms: times[Math.ceil(times.length * 0.95) - 1],
    })
  );
}
console.log({ used });
