// A dedicated host process owns provider credentials and the control database lease.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  openSync,
  closeSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { rawDatabase } from "../../src/database/client.js";
import { step } from "../../src/admin/evaluation-runner.js";
import { memoryReport } from "../../src/admin/memory-report.js";
import { knowledgeReport } from "../../src/admin/knowledge-report.js";
import catalog from "../../src/admin/evaluation-catalog.json" with { type: "json" };
import { agentIds, agentSuite } from "../../src/admin/agent-suite.js";
import { prepareAgent, scoreAgent } from "../w8/centre.mjs";
import { startRelay } from "./relay.mjs";

process.umask(0o077);
const db = rawDatabase();
const load = (f) => JSON.parse(readFileSync(f, "utf8"));
const save = (f, d) => writeFileSync(f, JSON.stringify(d), { flag: "wx" });
const python = (...args) => JSON.parse(execFileSync("python3", ["-B", ...args], { encoding: "utf8" }));
const folder = (id) => {
  assert(/^[a-f0-9-]{36}$/.test(id));
  return process.cwd() + "/.w7-runs/job-" + id;
};
function reconcile(dir, memory) {
  const calls = readFileSync(dir + "/calls.jsonl", "utf8")
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
  const meter = { calls: calls.length, input: 0, output: 0, ri: 0, ro: 0 };
  for (const c of calls) {
    meter.input += c.input;
    meter.output += c.output;
  }

  const ledger = memory
    ? load(dir + "/audit.json").usage.filter((r) => r.metric === "model")
    : load(dir + "/ledger.json");
  assert(ledger.length === meter.calls && ledger.every((r) => r.state === "settled" && r.outcome === "completed"));
  assert.equal(
    ledger.reduce((n, r) => n + Number(r.charged_tokens), 0),
    meter.input + meter.output,
  );
  return meter;
}

async function publish(dir) {
  const task = load(dir + "/task.json");
  const plan = task.plan;
  assert.equal(folder(task.id), dir);
  const memory = plan.suite === catalog.memory.suite;
  const agent = plan.suite === agentSuite;
  if (!agent) reconcile(dir, memory);
  const meta = {
    version: plan.version,
    revision: task.revision,
    mode: "local",
    batch: 1,
  };
  let report;
  if (agent) report = scoreAgent(dir, task);
  else if (memory) {
    const scored = python("scripts/evaluations/preflight.py", "memory", "--replay", dir);
    report = memoryReport({ ...scored, ...meta });
  } else {
    const data = python("scripts/w7/report.py", dir + "/vue", "B", ...plan.items);
    assert.equal(data.revision, task.revision);
    report = knowledgeReport({
      ...data,
      ...meta,
      suite: plan.suite,
      route: "B",
      rubric: plan.rubric,
    });
  }
  const {
    rows: [{ id }],
  } = await db.query("SELECT workbench_scope.publish_evaluation($1,$2,$3) id", [task.id, task.lease, report]);
  assert(id, "Task stopped or not reconciled");
  writeFileSync(dir + "/archived", id);
  console.log("Archived", task.id, id);
}

// Only the private job directory accepts review input. A completed review never triggers a provider call.
const attempted = new Map();
async function publishReviewed() {
  if (!existsSync(".w7-runs")) return;
  for (const name of readdirSync(".w7-runs")) {
    if (!/^job-[a-f0-9-]{36}$/.test(name)) continue;
    const dir = folder(name.slice(4));
    if (
      existsSync(dir + "/archived") ||
      !existsSync(dir + "/review-template.json") ||
      !existsSync(dir + "/review.json")
    )
      continue;
    const contents = readFileSync(dir + "/review.json", "utf8");
    if (attempted.get(dir) === contents) continue;
    try {
      await publish(dir);
      attempted.delete(dir);
    } catch {
      attempted.set(dir, contents);
      console.error("Review or archive check failed", name);
    }
  }
}

async function execute(task) {
  const { plan, id } = task;
  const dir = folder(id);
  const memory = plan.suite === catalog.memory.suite;
  const agent = plan.suite === agentSuite;
  const suite = Object.keys(catalog).find((k) => catalog[k].suite === plan.suite);
  const options = catalog[suite];
  let stage = "preflight";
  let relay;
  let child;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const status = await step(db, task, "heartbeat");
      if (!["running", "review"].includes(status)) child?.kill("SIGTERM");
    } catch {
      child?.kill("SIGTERM");
    } finally {
      busy = false;
    }
  }, 3000);
  try {
    assert(plan.mode === "live" && plan.confirmed === true);
    for (const [k, v] of Object.entries(options)) assert.equal(plan[k], v);
    const pre = python("scripts/evaluations/preflight.py", suite);
    assert.equal(plan.version, "v" + pre.version);
    const allowed = agent
      ? agentIds
      : Array.from({ length: memory ? 12 : 40 }, (_, i) => String(i + 1).padStart(2, "0"));
    const itemsExpected = allowed.flatMap((n) => (memory ? [n + "-basic", n + "-semantic"] : [n]));
    assert(
      plan.items.length > 0 &&
        plan.items.every((item) => itemsExpected.includes(item)) &&
        new Set(plan.items).size === plan.items.length,
    );
    if (memory)
      assert(
        plan.items.every((item) =>
          plan.items.includes(item.slice(0, 3) + (item.endsWith("basic") ? "semantic" : "basic")),
        ),
      );
    assert(!pre.dirty, "Commit changes before starting a live evaluation");
    mkdirSync(process.cwd() + "/.w7-runs", { recursive: true });
    task.revision = pre.revision;
    mkdirSync(dir, { recursive: false });
    save(dir + "/task.json", task);
    if (memory)
      for (let i = 1; i <= 12; i++) {
        const file = "qf-memory-" + String(i).padStart(2, "0") + ".json";
        copyFileSync("eval/cases/" + file, dir + "/" + file);
      }
    if (agent) prepareAgent(dir, plan);
    stage = "execution";
    relay = await startRelay(db, task, dir, memory);
    const items = agent ? plan.items : [...new Set(plan.items.map((i) => i.slice(0, 2)))];
    if (!agent) assert(items.every((i) => /^\d\d$/.test(i)));
    const log = openSync(dir + "/run.log", "wx");
    const env = Object.fromEntries(
      ["PATH", "HOME", "TMPDIR", "DOCKER_HOST", "DOCKER_CONTEXT", "LANG"].map((k) => [k, process.env[k]]),
    );
    const script = dir + "/isolated.sh";
    copyFileSync(agent ? "scripts/w8/centre.sh" : "scripts/evaluations/isolated.sh", script);
    child = spawn("bash", [script, ...items], {
      env: {
        ...env,
        OUT: dir,
        EVAL_SUITE: suite,
        EVAL_RELAY: relay.url,
        W7_EXPERIMENT: "job-" + id,
        W7_REVISION: task.revision,
      },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    const [code] = await once(child, "exit");
    child = null;
    assert.equal(code, 0, "Isolated run failed");
    await relay.close();
    relay = null;
    if (agent) {
      stage = "archive";
      await publish(dir);
      return;
    }
    const meter = reconcile(dir, memory);
    console.log(id, meter);
    stage = "archive";
    if (memory) {
      for (const f of ["audit", "complete"]) {
        const file = dir + "/" + f + ".json";
        writeFileSync(file, JSON.stringify({ ...load(file), meter }));
      }
      const template = {
        boundaries_verified: false,
        blocked: [],
        bad: [],
        basic: {},
        facts: {},
        masks: {},
        notes: Array(12).fill(""),
        source: "human",
      };
      for (const item of plan.items) {
        const seed = load(dir + "/" + item + ".json").sessions[0];
        if (seed.id === "S" && !Object.values(seed.after).some((v) => v.length)) continue;
        const n = Number(item.slice(0, 2));
        if ([2, 8, 12].includes(n)) template.facts[item] = null;
        if (item.endsWith("basic")) template.basic[n] = ["", ""];
        else template.masks[n] = "";
      }
      save(dir + "/review-template.json", template);
      console.log("Review required", dir);
    } else await publish(dir);
  } catch (error) {
    console.error(stage, error.message.slice(0, 160));
    // Preserve the review lease for offline retries after a reconciled run.
    if (stage !== "archive") await step(db, task, "fail", stage);
    throw Error("Evaluation halted");
  } finally {
    clearInterval(timer);
    await relay?.close();
  }
}

try {
  assert.equal((await db.query("SELECT current_user AS role")).rows[0].role, "workbench_worker");
  const [command, id] = process.argv.slice(2);
  if (command === "reviews") await publishReviewed();
  else if (command === "publish") await publish(folder(id));
  else {
    assert(["once", "watch"].includes(command));
    do {
      if (command === "watch") await publishReviewed();
      const {
        rows: [{ task }],
      } = await db.query("SELECT workbench_scope.claim_evaluation('live') task");
      if (task) {
        try {
          await execute(task);
        } catch (error) {
          if (command !== "watch") throw error;
          console.error(task.id, "halted");
        }
      } else if (command === "watch") await delay(3000);
    } while (command === "watch");
  }
} finally {
  await db.end();
}
