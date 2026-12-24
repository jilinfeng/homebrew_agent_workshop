// Only run inside verify-workbench.sh's disposable PostgreSQL + filesystem.
// The provider transport is replaced before any run. No live network fallback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { database, rawDatabase, withDatabaseScope } from "../../src/database/client.js";
import { appendRunEvent } from "../../src/workbench/chat/chats.js";
import { listMemories, saveLearnedMemory, recallScope, searchMemories } from "../../src/capabilities/memory.js";
import { prepareMemory } from "../../src/capabilities/memory-runtime.js";
import { memoryEndpoint, organizerTarget } from "../../src/capabilities/memory-settings.js";
import { prepareBasic, prepareSemantic, checkMemories } from "../../src/capabilities/memory-organizer.js";
import { modelProfile } from "../../src/agent-runtime/pi-session.js";
import { cases } from "../memory-cases.mjs";
import { samples, fingerprint } from "./samples.mjs";
import { vectorScores } from "../../src/capabilities/memory-vectors.js";
import { dataset } from "./dataset.mjs";
import { capacity } from "./capacity.mjs";
import { rank } from "./rank.mjs";
import { aliasTitles, parseClaim, compareClaims } from "../../src/capabilities/memory-claims.js";
import { judge, summarize } from "./results.mjs";

assert.equal(process.env.W6_TEST_P2, "1");
assert.equal(process.env.PGDATABASE, "p5_ci");
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.equal(process.env.P5_TEST_FIXTURE, join(process.env.P1_DATA_DIR, "../fixture.json"));
const fixture = JSON.parse(await readFile(process.env.P5_TEST_FIXTURE, "utf8"));
const frozen = process.env.W6_P2_FROZEN;
const { holdout, holdoutFingerprint, retrieved, name } = await dataset();
const eventSet = name === "P4.5" && await import("./p45-events.mjs");
const extra = name === "P4.5" ? await import("./p45-contrast.mjs") : name === "P4" ? await import("./p4-contrast.mjs") : null;
if (frozen) execFileSync(process.execPath, ["scripts/compare-memory.mjs", "score", "full", frozen]);
const model = "deepseek";
process.env.MEMORY_ORGANIZER_MODEL = model;
process.env.MEMORY_SEMANTIC = "1";
process.env.MEMORY_EXPAND_BATCH = "0";
const admin = new pg.Client();
await admin.connect();
process.env.PGUSER = "workbench_worker";
process.env.PGPASSWORD = process.env.WORKBENCH_WORKER_DB_PASSWORD;
let reply;
globalThis.fetch = async (url, { body, headers }) => {
  assert.equal(url, "https://api.deepseek.com/chat/completions");
  assert.match(headers.Authorization, /^Bearer synthetic-p2-[ab]$/);
  const { choice, tokens } = await reply(body);
  return Response.json({ choices: [choice], usage: { total_tokens: tokens } });
};
const sql = (text, ...args) => admin.query(text, args);
const signal = new AbortController().signal;
const groups = {};
const corrections = process.env.W6_TEST_CORRECTIONS === "1";
const recorded = process.env.W6_TEST_P7_REPLAY === "1";
const projectRefs = process.env.W6_P75_REFS === "1";
if (projectRefs) assert.ok(recorded, "Projection requires recorded P7 proposals");
const captures = new Map();
let replaySet;
if (recorded) {
  assert.ok(process.env.MEMORY_NLI_SOCKET && !frozen && !holdout);
  const { holdout: cases, holdoutFingerprint: hash } = await import("../p6-memory/p7.mjs");
  replaySet = cases;
  const dir = ".w7-runs/p7";
  const summary = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"));
  assert.equal(summary.holdoutFingerprint, hash);
  for (const name of await readdir(join(dir,"requests"))) {
    if (!name.endsWith(".json")) continue;
    const r = JSON.parse(await readFile(join(dir,"requests",name),"utf8"));
    if (r.stage !== "main" || r.arm !== "semantic" || r.type !== "organizer") continue;
    assert.ok(!captures.has(r.index) && r.finish && typeof r.result === "string");
    captures.set(r.index,r);
  }
  assert.equal(captures.size, summary.semantic.organizer.calls);
}
let rankStats;
const canonical = [
  "默认使用中文回复",
  "默认使用英语回复",
  "回答风格偏好为简洁",
  "默认用表格格式输出",
  "默认用Markdown格式输出",
];
const historical = cases.map((s, i) => ({
  ...s,
  target: s.notes.findIndex((n) => n.id === "expected"),
  expectedContent: canonical[i - 30],
  query: s.group === "REINFORCE" ? s.prompts[0].slice(2) : "我之前怎么要求" + s.prompts[0].slice(2, 4) + "的",
}));

async function run(arm, account, set, predictions) {
  const forced = arm === "contrast" || arm === "events";
  const w = fixture[account].workspaceId;
  const scope = (fn) => withDatabaseScope({ workspaceId: w }, fn);
  const projectId = randomUUID();
  await sql("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,$3)", projectId, w, arm);
  await sql(
    "UPDATE memory_settings SET semantic=$2,version=gen_random_uuid() WHERE workspace_id=$1",
    w,
    arm !== "basic"
  );
  const rows = [];
  for (const [index, s] of set.entries()) {
    const project = s.project ? projectId : null;
    const list = () => scope(() => listMemories(w, project));
    const session = async () => {
      const id = randomUUID();
      await sql(
        "INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'P2',$3)",
        id,
        w,
        project
      );
      return id;
    };
    async function turn(text, age = 0) {
      const id = randomUUID();
      await sql(
        `INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt,organizer_target,created_at)
        VALUES($1,$2,$3,$4,'zh-CN',$5,$6,now()-$7*interval '1 day')`,
        id,
        w,
        await session(),
        model,
        text,
        age ? null : organizerTarget(),
        age
      );
      await scope(() => appendRunEvent(database(), id, { status: "completed" }, { status: "completed" }));
      return id;
    }
    assert.equal((await list()).length, 0);
    for (const n of [...s.notes].reverse()) {
      // Two prior sessions give each target a finite lifetime. A new explicit
      // vote must promote it to long, and removal must reverse the promotion.
      const runs = [await turn(n.content, 7), await turn(n.content, 6)];
      await scope(() =>
        saveLearnedMemory(w, {
          title: n.title,
          content: n.content,
          kind: project ? "decision" : "preference",
          projectId: project,
          runs,
          explicitRuns: [],
        })
      );
    }
    const before = await list();
    assert.deepEqual(
      before.map((n) => n.content),
      s.notes.map((n) => n.content)
    );
    assert.ok(before.every((n) => n.stage === "active" && n.evidence.length === 2));
    const runs = [];
    for (const text of s.prompts) runs.push(await turn(text));
    const queued = await sql(
      "UPDATE memory_pending SET due=now()-interval '1 minute' WHERE workspace_id=$1",
      w
    );
    assert.equal(queued.rowCount, runs.length);
    await sql(
      "UPDATE p1_sessions SET updated_at=now()-interval '1 hour',last_finished=now()-interval '1 hour' WHERE last_finished>now()-interval '30 minutes'"
    );
    await sql(
      "UPDATE workbench_usage.ledger SET created_at=now()-interval '25 hours' WHERE run_type='memory' AND created_at>now()-interval '24 hours'"
    );
    if (arm === "retrieved" || (arm === "selected" && ["UPDATE", "REINFORCE"].includes(s.group))) {
      // Only the visible note text and the new utterance go into ranking.
      // No target, neighbour, subsequent query or label is available to it.
      const [scores] = await vectorScores(s.prompts, before, [w, project, "rank"], 1200);
      const [top] = searchMemories(before, s.prompts[0], true, scores);
      predictions[s.id] = before.indexOf(top);
    }
    const replay = set === historical;
    let plan, capture;
    if (replay) {
      const prepare = arm === "basic" ? prepareBasic : prepareSemantic;
      plan = await prepare(
        { query: async () => {} },
        s.project,
        s.prompts.map((prompt, i) => ({
          prompt,
          created_at: new Date(i),
          run_id: i,
          session_id: i,
          aged: true,
        })),
        s.notes,
        new Map(),
        () => {},
        model,
        modelProfile(model, {}, "off")
      );
      if (plan) capture = JSON.parse(await readFile(join(frozen, arm + "-" + index + ".json"), "utf8"));
    }
    let sent = false,
      matched = false,
      transportError;
    reply = (body) => {
      try {
        assert.ok(!sent);
        sent = true;
        if (replay) {
          assert.equal(body, plan.body);
          if (arm === "semantic" && s.group === "REINFORCE") {
            const [a] = JSON.parse(capture.choice.message.content).actions;
            matched = a.op === "REINFORCE" && a.target === "M" + (s.target + 1);
          }
          return capture;
        }
        const input = JSON.parse(JSON.parse(body).messages[1].content);
        if (arm === "basic") {
          assert.deepEqual(input, [{ ref: "u1", text: s.prompts[0] }]);
          return { choice: { finish_reason: "stop", message: { content: '{"keep":["u1"]}' } }, tokens: 1 };
        }
        assert.deepEqual(Object.values(input.sources), s.prompts);
        if (arm === "recorded") {
          const receipt = captures.get(index);
          assert.ok(receipt);
          const unmasked = input.notes.split("\n");
          assert.equal(unmasked.length, s.notes.length);
          for (const [i,n] of s.notes.entries())
            assert.equal(unmasked[i], ["M"+(i+1),n.title,n.content].join("|"));
          // Counterfactual for the new reference-only prompt. Never alter a
          // target, ref, operation, label or original on-disk receipt.
          let content = receipt.result;
          if (projectRefs) {
            const response = JSON.parse(content);
            for (const action of response.actions)
              if (action.op === "REINFORCE") delete action.slots;
            content = JSON.stringify(response);
          }
          return { choice:{finish_reason:receipt.finish,message:{content}}, tokens:receipt.input+receipt.output };
        }
        const op = forced ? "REINFORCE" : s.group === "DISTINCT" ? "ADD" : s.group;
        const action = { op, refs: Object.keys(input.sources) };
        if (["UPDATE", "REINFORCE"].includes(action.op)) {
          const position = predictions ? predictions[s.id] : s.target;
          if (position === -1) {
            action.op = "IGNORE";
          } else {
            action.target = "M" + (position + 1);
            assert.equal(
              input.notes.split("\n")[position],
              [action.target, s.notes[position].title, s.notes[position].content].join("|")
            );
            matched = !!predictions && position === s.target;
          }
        }
        return {
          choice: { finish_reason: "stop", message: { content: JSON.stringify({ actions: [action] }) } },
          tokens: 1,
        };
      } catch (error) {
        transportError = error;
        throw error;
      }
    };
    const diagnostics = {};
    const status = await checkMemories(signal, diagnostics);
    if (arm === "recorded") assert.equal(sent, captures.has(index));
    if (diagnostics.unavailable && (extra || recorded))
      throw new Error("Local NLI requested but failed to return scores");
    if (transportError) throw transportError;
    assert.equal(status, sent ? "sent" : undefined, arm + " " + (index + 1) + " " + status);
    if (replay) assert.equal(sent, !!plan);
    assert.equal((await sql("SELECT FROM memory_pending WHERE workspace_id=$1", w)).rowCount, 0);
    const after = await list();
    assert.ok(after.every((n) => n.projectId === project));
    assert.equal((await sql("SELECT FROM p3_memories WHERE workspace_id=$1", w)).rowCount, after.length);
    const expectation = arm === "wrong" ? { ...s, group: "IGNORE" } : s;
    const row = {
      number: s.id && !forced && !recorded && !corrections ? (holdout?.includes(s) ? holdout : samples).indexOf(s) + 1 : index + 1,
      ...(forced && { variant: s.variant }),
      id: s.id,
      group: s.group,
      noOverlap: s.noOverlap,
      matched: predictions?.[s.id] != null || arm === "semantic" ? matched : null,
      sent,
      ...judge(expectation, before, after, runs),
    };
    if (recorded) {
      row.blockedAdds = diagnostics.blockedAdds ?? 0;
      row.ungrounded = diagnostics.ungrounded ?? 0;
      row.saved = after.filter(n => n.sourceRun === runs[0]).map(n => n.content);
    }
    if (diagnostics.checked) {
      row.nliChecked = diagnostics.checked;
      row.nliSupported = diagnostics.supported ?? 0;
    }
    if (predictions) row.selected = predictions[s.id];
    if (s.group === "REINFORCE" && !row.correct) {
      const prior = before[s.target];
      const old = parseClaim(prior.content);
      const comparison = compareClaims(old, parseClaim(s.prompts[0]));
      const aliases = aliasTitles(prior.title, prior.content);
      const ambiguous = before.some(
        (n) => n.id !== prior.id && aliasTitles(n.title, n.content).some((name) => aliases.includes(name))
      );
      row.diagnostic =
        predictions?.[s.id] === -1
          ? "noTarget"
          : predictions && !matched
            ? "wrongTarget"
            : !sent
              ? "notSent"
              : comparison !== "equivalent"
                ? comparison
                : !old.titles.includes(prior.title)
                  ? "titleMismatch"
                  : ambiguous
                    ? "ambiguousTarget"
                    : "other";
    }
    if (row.correct) {
      const note = after.find((n) => n.sourceRun === runs[0]);
      const run = {
        workspace_id: w,
        session_id: await session(),
        project_id: project,
        id: randomUUID(),
        model,
      };
      const start = performance.now();
      const memory = await scope(() => prepareMemory(run, s.query, true));
      const profile = {};
      memory.bind?.(profile);
      const request = await profile.prepareContext?.(
        { messages: [{ role: "user", content: s.query }] },
        { contextWindow: 32000 }
      );
      row.ms = +(performance.now() - start).toFixed(2);
      row.injected =
        !!request?.systemPrompt?.includes(note.id) && request.systemPrompt.includes(note.content);
      if (!row.injected && memory.bind) {
        const tool = memory.tools.find((t) => t.name === "memory_search");
        const response = await scope(() =>
          tool.execute("test", {
            query: s.prompts[0].replace(/^(以后|今后|请记住)/u, ""),
            scope: project ? "project" : "personal",
          })
        );
        row.found = JSON.parse(response.content[0].text).some(
          (r) => r.id === note.id && r.revision === note.revision
        );
      }
      const temporary = await scope(() => prepareMemory({ ...run, temporary: true }, s.query, true));
      assert.equal(temporary.bind, undefined);
      if (project) assert.ok(!(await scope(() => recallScope(w, null))).some((m) => m.id === note.id));
      await sql("DELETE FROM p1_runs WHERE id=$1 AND workspace_id=$2", runs[0], w);
      const visible = await scope(() => recallScope(w, project));
      if (s.group === "REINFORCE") {
        const demoted = visible.find((m) => m.id === note.id);
        assert.equal(demoted.stage, "active");
        assert.deepEqual(demoted.evidence, before[s.target].evidence);
      } else assert.ok(!visible.some((m) => m.id === note.id));
      row.removed = true;
    }
    rows.push(row);
    await sql(
      "DELETE FROM p3_memories WHERE workspace_id=$1 AND id=ANY($2::uuid[])",
      w,
      after.map((n) => n.id)
    );
  }
  const summary = summarize(rows);
  console.log(arm, JSON.stringify(summary));
  groups[arm] = { summary, rows };
}

try {
  for (const { workspaceId, memory } of Object.values(fixture)) {
    await sql(
      "INSERT INTO memory_settings(workspace_id,endpoints,organizer,semantic) VALUES($1,$2,$3,true)",
      workspaceId,
      { deepseek: memoryEndpoint(model) },
      model
    );
    assert.equal(
      (await sql("DELETE FROM p3_memories WHERE workspace_id=$1 AND id=$2", workspaceId, memory)).rowCount,
      1
    );
  }
  if (corrections) {
    assert.ok(!recorded && !frozen && !holdout);
    const first = await import("./p45.mjs");
    const second = await import("../p6-memory/p65.mjs");
    const updates = [...first.holdout, ...second.holdout].filter(s => s.group === "UPDATE");
    assert.equal(updates.length, 20);
    await run("basic", "a", updates);
    await run("semantic", "b", updates);
    for (const { rows } of Object.values(groups))
      assert.ok(rows.every(r => r.correct && r.injected && r.removed));
  } else if (recorded) {
    await run("recorded", "a", replaySet);
    groups.recorded.protocol = projectRefs ? "P7.5-refs-only" : "P7-original";
    if (process.env.W6_P2_REPORT)
      await writeFile(process.env.W6_P2_REPORT, JSON.stringify(groups.recorded, null, 2)+"\n", {flag:"wx", mode:0o600});
  } else await verifyHistorical();
} finally {
  await admin.end();
  await rawDatabase().end();
}

async function verifyHistorical() {
  await run("ideal", "a", samples);
  if (holdout) {
    await run("holdout", "a", holdout);
    const targets = holdout.filter((s) => s.group === "REINFORCE");
    await run("wrong", "a", targets, Object.fromEntries(targets.map((s) => [s.id, s.near])));
    assert.equal(groups.wrong.rows.filter((r) => r.sent && !r.matched).length, targets.length);
    assert.equal(groups.wrong.summary.writes, 0, "an incorrect target received a vote");
    if (name === "P4.5") {
      // Observe every write with the action fixed, ranking both types of
      // existing-note actions locally. Keep the historical 40-case view.
      await run("selected", "a", holdout, {});
      const rows = groups.selected.rows.filter(r => r.group === "REINFORCE");
      groups.retrieved = { rows, summary: summarize(rows) };
    } else if (retrieved) await run("retrieved", "a", targets, {});
    if (extra) {
      await run("contrast", "a", extra.contrast);
      if (eventSet) {
        await run("events", "a", eventSet.events);
        assert.ok(groups.events.rows.every(r => r.sent));
      }
      // Consent and sensitivity filters run before transport. Never bypass
      // those filters to manufacture a forced proposal for a negative case.
      const screened = groups.contrast.rows.filter(r => !r.sent);
      assert.ok(screened.every(r => !r.writes), "pre-screened sample was written");
      // Keep the address-related positive in the denominator as a miss.
      if (name === "P4.5") assert.deepEqual(screened.map(r => r.number), [66,68,69,70]);
      else assert.ok(screened.every(r => !r.expectWrite), "unexpected pre-screen outcome");
      console.log("contrast screened before proposal", screened.map(r => r.number));
      if (process.env.MEMORY_NLI_SOCKET) {
        assert.ok(groups.contrast.rows.some(r => r.nliChecked), "local model was never exercised");
      }
    }
  }
  if (process.env.W6_P2_NLI) {
    const targets = samples.filter((s) => s.group === "REINFORCE");
    const ranked = rank(
      process.env.W6_P2_PYTHON,
      process.env.W6_P2_NLI,
      targets.map((s) => ({ prompt: s.prompts[0], notes: s.notes.map((n) => n.content) }))
    );
    rankStats = ranked.stats;
    await run("rank", "a", targets, Object.fromEntries(targets.map((s, i) => [s.id, ranked.indices[i]])));
  }
  if (frozen) {
    await run("basic", "a", historical);
    await run("semantic", "b", historical);
  }
  const project = randomUUID();
  await sql(
    "INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,'P2-load')",
    project,
    fixture.b.workspaceId
  );
  // The historical "basic" arm turned off semantic recall in workspace A.
  await sql(
    "UPDATE memory_settings SET semantic=true,version=gen_random_uuid() WHERE workspace_id=$1",
    fixture.a.workspaceId
  );
  const load = [
    await capacity(sql, fixture.a.workspaceId, null),
    await capacity(sql, fixture.b.workspaceId, project),
  ];
  const result = { fingerprint, labelSource: "AI", groups, rankStats, load };
  if (holdout) {
    // All notes are owned by this disposable test. Reset between full libraries.
    for (const { workspaceId } of Object.values(fixture))
      await sql("DELETE FROM p3_memories WHERE workspace_id=$1", workspaceId);
    if (eventSet) result.eventFingerprint = eventSet.eventFingerprint;
    if (extra) result.contrastFingerprint = extra.contrastFingerprint;
    result.holdoutName = name;
    result.holdoutFingerprint = holdoutFingerprint;
    result.holdoutLoad = [
      await capacity(sql, fixture.a.workspaceId, null, holdout),
      await capacity(sql, fixture.b.workspaceId, project, holdout),
    ];
    for (const { rows, controls, ...stats } of result.holdoutLoad)
      console.log("fresh", JSON.stringify(stats));
  }
  for (const { rows, controls, ...stats } of load) console.log("capacity", JSON.stringify(stats));
  if (process.env.W6_P2_REPORT)
    await writeFile(process.env.W6_P2_REPORT, JSON.stringify(result, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
}
