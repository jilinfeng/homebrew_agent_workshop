// Disposable PostgreSQL and workspace only. Exercise the actual runtime and
// inspect the post-budget context passed to the model. No completion requests.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { rawDatabase, withDatabaseScope } from "../../src/database/client.js";
import { saveMemory, recallScope } from "../../src/capabilities/memory.js";
import { memoryEndpoint } from "../../src/capabilities/memory-settings.js";
import { prepareMemory } from "../../src/capabilities/memory-runtime.js";
import { vectorScores } from "../../src/capabilities/memory-vectors.js";
import { notes, probes, fingerprint } from "./cases.mjs";
import { task } from "../w8/cases.mjs";
import { holdout } from "../p6-memory/p65.mjs";
import { evaluate } from "./metrics.mjs";

assert.equal(process.env.W6_TEST_RELEVANCE, "1");
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.equal(process.env.PGDATABASE, "p5_ci");
assert.equal(process.env.P5_TEST_FIXTURE, join(process.env.P1_DATA_DIR, "../fixture.json"));
assert.ok(process.env.W6_RELEVANCE_REPORT);
globalThis.fetch = async () => {
  throw new Error("No external calls allowed");
};
const {
  a: { workspaceId, memory },
} = JSON.parse(await readFile(process.env.P5_TEST_FIXTURE, "utf8"));
const admin = new pg.Client();
await admin.connect();
const model = "qwen";
const project = randomUUID();
const scope = (fn) => withDatabaseScope({ workspaceId }, fn);
process.env.PGUSER = "workbench_worker";
process.env.PGPASSWORD = process.env.WORKBENCH_WORKER_DB_PASSWORD;
process.env.MEMORY_ORGANIZER_MODEL = model;
process.env.MEMORY_SEMANTIC = "1";

async function setup() {
  await admin.query("INSERT INTO p5_projects(id,workspace_id,name) VALUES($1,$2,'relevance')", [
    project,
    workspaceId,
  ]);
  await admin.query(
    "INSERT INTO memory_settings(workspace_id,endpoints,organizer,semantic) VALUES($1,$2,$3,true)",
    [workspaceId, { qwen: memoryEndpoint(model) }, model]
  );
  assert.equal(
    (await admin.query("DELETE FROM p3_memories WHERE id=$1 AND workspace_id=$2", [memory, workspaceId]))
      .rowCount,
    1
  );
  const library = [...notes, { title: "回复语言", content: "默认使用中文回复", personal: true }];
  for (const personal of [true, false]) {
    const count = library.filter((n) => n.personal === personal).length;
    for (let i = count; i < (personal ? 40 : 100); i++)
      library.push({
        title: (personal ? "个人样品柜" : "项目样品柜") + i,
        content: "样品柜" + i + "配备防潮隔板",
        personal,
      });
  }
  for (const { title, content, personal } of library)
    await scope(() =>
      saveMemory(workspaceId, null, {
        title,
        content,
        summary: content,
        projectId: personal ? null : project,
        kind: personal ? "preference" : "decision",
      })
    );
  const items = await scope(() => recallScope(workspaceId, project));
  assert.equal(items.length, 140);
  assert.equal(new Set(items.map((n) => n.title)).size, 140);
  if (process.env.MEMORY_VECTOR_SOCKET) {
    const [scores] = await vectorScores(["独立验收预热"], items, [workspaceId, "preflight"], 5000);
    assert.equal(scores?.size, items.length);
  }
  return items;
}

async function sessions(count) {
  const ids = Array.from({ length: count }, () => randomUUID());
  await admin.query(
    "INSERT INTO p1_sessions(id,workspace_id,title,project_id) SELECT unnest($1::uuid[]),$2,'probe',$3",
    [ids, workspaceId, project]
  );
  return ids;
}

async function ask(query, byId, projectId = project, session) {
  const run = {
    workspace_id: workspaceId,
    project_id: projectId,
    session_id: session ?? randomUUID(),
    id: randomUUID(),
    model,
  };
  if (!session)
    await admin.query("INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'probe',$3)", [
      run.session_id,
      workspaceId,
      projectId,
    ]);
  const start = performance.now();
  const memory = await scope(() => prepareMemory(run, query, true));
  const contextStart = performance.now();
  const profile = {};
  let refs = [];
  memory.bind?.(profile, async (ctx) => {
    refs = ctx.refs;
  });
  const request = await profile.prepareContext?.(
    { messages: [{ role: "user", content: query }] },
    { contextWindow: 32000 }
  );
  const end = performance.now();
  const ms = +(end - start).toFixed(2);
  const prompt = request?.systemPrompt ?? "";
  const mounted = Object.values(memory.files ?? {}).flatMap((group) => Object.keys(group));
  for (const id of new Set([...mounted, ...refs.map((r) => r.id)])) {
    const item = byId.get(id);
    assert.ok(item && (!item.projectId || item.projectId === projectId), "out-of-scope note");
  }
  const titles = refs.map((ref) => {
    const n = byId.get(ref.id);
    assert.ok(prompt.includes(n.id) && prompt.includes(n.content) && mounted.includes(n.id));
    return n.title;
  });
  assert.equal(mounted.length, refs.length, "unexpected mounted note");
  return {
    memory,
    row: {
      ms,
      contextMs: +(end - contextStart).toFixed(3),
      available: !!request,
      style: titles.includes("回复语言"),
      hits: titles.filter((t) => t !== "回复语言"),
    },
  };
}
// Outside the timed batches, exercise real permission and file transitions
// on the same worker. Both fresh lookups and previous handles must agree.
async function transitions(byId) {
  const { title } = notes.find((n) => !n.personal);
  const target = [...byId.values()].find((n) => n.title === title);
  const { query } = probes.find((p) => p.group === "explicit" && p.expected[0] === title);
  async function active() {
    const result = await ask(query, byId);
    assert.ok(result.row.hits.includes(title));
    await scope(() => result.memory.guard());
    return result.memory;
  }
  const invalidated = (m) =>
    assert.rejects(
      scope(() => m.guard()),
      /memoryConflict/
    );
  const prior = await active();
  const content = title + "必须标明变更日期";
  const updated = await scope(() =>
    saveMemory(workspaceId, target.id, {
      projectId: project,
      title,
      kind: target.kind,
      revision: target.revision,
      content,
      summary: content,
    })
  );
  assert.equal(updated.revision, target.revision + 1);
  byId.set(updated.id, updated);
  await invalidated(prior);
  const changed = await active();
  // The worker cannot change consent or delete memories. Simulate a
  // concurrent web edit using the isolated fixture connection.
  const exclude = async (excluded) =>
    assert.equal(
      (
        await admin.query(
          "UPDATE memory_settings SET excluded=$2,version=gen_random_uuid() WHERE workspace_id=$1",
          [workspaceId, excluded]
        )
      ).rowCount,
      1
    );
  await exclude([project]);
  await invalidated(changed);
  const denied = await ask(query, byId);
  assert.equal(denied.row.available, false);
  assert.deepEqual(denied.memory.tools, []);
  await exclude([]);
  await invalidated(changed);
  const restored = await active();
  // Leave both the Markdown file and its cached copy in place.
  assert.equal(
    (await admin.query("DELETE FROM p3_memories WHERE id=$1 AND workspace_id=$2", [updated.id, workspaceId]))
      .rowCount,
    1
  );
  byId.delete(updated.id);
  await invalidated(restored);
  const after = await ask(query, byId);
  assert.ok(after.row.available && !after.row.hits.includes(title));
  assert.ok(!after.memory.context.versions.some(([id]) => id === updated.id));
  return true;
}

// Run after scoring so the frozen library and timings remain unchanged.
async function checkCorrections(items, byId) {
  const stores = task("W03");
  const update = holdout.find(s => s.group === "UPDATE" && s.project);
  const old = update.notes[update.target];
  const fillers = items.filter(n => n.title.startsWith("项目样品柜"));
  const rows = stores.inputs["stores.txt"].trim().split("\n").map(content => ({
    title: content.split(" ")[0], content,
  }));
  for (const { title, content } of [...rows, old]) {
    const { id, revision } = fillers.pop();
    const saved = await scope(() => saveMemory(workspaceId, id, {
      projectId: project, kind: "decision", title, content, summary: content, revision,
    }));
    byId.set(id, saved);
  }
  for (const [topic, excluded, expected] of [
    [stores.turns[1], rows[1].title, [rows[0].title]],
    [update.prompts[0], old.title, []],
  ]) {
    const { memory, row } = await ask(topic, byId);
    assert.ok(row.available);
    const search = memory.tools.find(t => t.name === "memory_search");
    const result = await scope(() => search.execute("verify", { query: excluded, scope: "project" }));
    const hits = JSON.parse(result.content[0].text);
    assert.deepEqual(row.hits, expected);
    assert.ok(!hits.some(n => n.title === excluded));
  }
  assert.deepEqual((await ask(update.query, byId)).row.hits, [old.title]);
}

try {
  const items = await setup();
  const byId = new Map(items.map((n) => [n.id, n]));
  const batches =
    process.env.W6_RELEVANCE_LOAD === "1"
      ? await (
          await import("./load.mjs")
        ).loadTest((query, session) => ask(query, byId, project, session), sessions)
      : null;
  const rows = batches?.[0].rows ?? [];
  if (!batches)
    for (const { query, id } of probes) {
      const { row } = await ask(query, byId);
      rows.push({ id, ...row });
    }
  const { summary } = evaluate(rows);
  // A general question does not revoke explicit search permission. Check
  // exact-title searches and confirm private chats cannot search the project.
  let direct = 0,
    isolated = 0;
  for (const [i, n] of notes.entries()) {
    const probe = probes.find((p) => p.group === "common" && p.query.includes(n.title));
    const { memory } = await ask(probe?.query ?? "什么是" + n.title, byId);
    const lookup = async (m, which) =>
      JSON.parse(
        (
          await scope(() =>
            m.tools
              .find((t) => t.name === "memory_search")
              .execute("verify", { query: n.title, scope: which })
          )
        ).content[0].text
      );
    const target = items.find((m) => m.title === n.title);
    assert.ok(
      (await lookup(memory, n.personal ? "personal" : "project")).some((r) => r.id === target.id),
      i + " direct search"
    );
    direct++;
    if (!n.personal) {
      const outside = await ask("按上次的约定，" + n.title + "有什么要求", byId, null);
      assert.deepEqual(await lookup(outside.memory, "project"), []);
      isolated++;
    }
  }
  if (!batches) await checkCorrections(items, byId);
  const report = {
    fingerprint,
    ...(batches && { batches, transitions: await transitions(byId) }),
    vectors: !!process.env.MEMORY_VECTOR_SOCKET,
    rows,
    summary,
    direct,
    isolated,
  };
  await writeFile(process.env.W6_RELEVANCE_REPORT, JSON.stringify(report, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log("P5", summary, { direct, isolated });
} finally {
  await admin.end();
  await rawDatabase().end();
}
