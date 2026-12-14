import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vectorScores } from "../src/capabilities/memory-vectors.js";
import { searchMemories } from "../src/capabilities/memory.js";
import {
  semanticGroups,
  semanticRequest,
  semanticActions,
  rankedSemanticRequest,
} from "../src/capabilities/memory-semantic.js";

const note = (title, content) => ({
  id: title,
  title,
  content,
  summary: content,
  kind: "preference",
  sourceRun: "private",
});
const items = [note("洗车", "每周洗车"), note("鞋子", "只买白鞋")];
const prompts = (...texts) =>
  semanticGroups(
    texts.map((prompt, i) => ({ prompt, created_at: new Date(i), run_id: i })),
    null
  );

test("a new vector hit needs a strong, unambiguous score and cannot supply evidence", () => {
  const find = (a, b) =>
    searchMemories(
      items,
      "清洁汽车",
      false,
      new Map([
        ["洗车", a],
        ["鞋子", b],
      ])
    );
  assert.deepEqual(find(0.87, 0.84), []);
  assert.deepEqual(find(0.65, 0.11), []);
  assert.deepEqual(find(0.81, 0.53), [items[0]]);
  const plan = semanticRequest("qwen", "test", prompts("以后清洁汽车只用清水"), items, false, [
    new Map([["洗车", 1]]),
  ]);
  const actions = [{ op: "REINFORCE", refs: ["S1"], target: "M1" }];
  assert.deepEqual(
    semanticActions({ finish_reason: "stop", message: { content: JSON.stringify({ actions }) } }, plan),
    []
  );
});

test("each source gets its own full row before competing templates fill the directory", () => {
  const rows = Array.from({ length: 95 }, (_, i) =>
    note("资料" + i, "资料" + i + "统一按拼音排列并使用双面打印".repeat(3))
  );
  const target = note("洗车周期", "每四周洗一次车");
  for (const notes of [
    [...rows, target],
    [target, ...rows.toReversed()],
  ]) {
    const plan = semanticRequest(
      "qwen",
      "test",
      prompts("以后资料66统一按拼音排列", "以后每隔28天清洁一回汽车"),
      notes
    );
    for (const item of [rows[66], target]) assert.ok(plan.catalog.find((m) => m.note === item).full);
    assert.ok(Buffer.byteLength(plan.body) <= 5200);
    assert.ok(plan.catalog.some((m) => !m.full));
  }
});

test("Unix ranker sees only scoped short text and falls back on invalid, hung or absent service", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mv-"));
  const path = join(dir, "s");
  const prior = process.env.MEMORY_VECTOR_SOCKET;
  process.env.MEMORY_VECTOR_SOCKET = path;
  const packets = [];
  let answer = () => "[[0.78,0.2]]";
  const server = createServer((socket) => {
    socket.on("error", () => {});
    let data = "";
    socket.setEncoding("utf8").on("data", (chunk) => {
      data += chunk;
      if (!data.endsWith("\n")) return;
      const request = JSON.parse(data);
      packets.push(request);
      const value = answer(request);
      if (value) socket.end(value + "\n");
    });
  });
  t.after(async () => {
    if (prior === undefined) delete process.env.MEMORY_VECTOR_SOCKET;
    else process.env.MEMORY_VECTOR_SOCKET = prior;
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const notes = [...items, note("凭证", "不应出现"), note("长", "文".repeat(161))];
  const get = (scope, ms = 500) => vectorScores(["今后清洁汽车"], notes, [scope], ms);
  assert.deepEqual(await get("a"), []);
  await new Promise((resolve) => server.listen(path, resolve));
  assert.deepEqual(await vectorScores(["口令"], items, ["a"]), []);
  assert.deepEqual(await get("a"), [
    new Map([
      ["洗车", 0.78],
      ["鞋子", 0.2],
    ]),
  ]);
  await get("b");
  assert.equal(packets.length, 2);
  assert.notEqual(packets[0].scope, packets[1].scope);
  assert.match(packets[0].scope, /^[0-9a-f]{64}$/);
  assert.deepEqual(packets[0], {
    scope: packets[0].scope,
    queries: ["清洁汽车"],
    notes: ["洗车 每周洗车", "鞋子 只买白鞋"],
  });
  for (const bad of ["[[1]]", "[[2,0]]", "[null]", "{}", "broken", null]) {
    answer = () => bad;
    assert.deepEqual(await get("a", bad ? 500 : 20), []);
  }
  answer = ({ notes }) => JSON.stringify([notes.map((s) => (s.startsWith("洗车") ? 0.91 : 0.1))]);
  const crowded = Array.from({ length: 80 }, (_, i) => note("条目" + i, "旅行用品".repeat(20) + i));
  const plan = await rankedSemanticRequest(
    "qwen",
    "test",
    prompts("以后清洁汽车"),
    [...crowded, ...items],
    false,
    ["a"]
  );
  assert.ok(plan.reranked && plan.catalog.find((m) => m.note === items[0]).full);
});
