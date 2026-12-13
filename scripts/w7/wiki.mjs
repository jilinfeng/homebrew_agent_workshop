import assert from "node:assert/strict";
import pg from "pg";
import { createServer } from "node:http";
import { once } from "node:events";
import { replaceSource, settingsFor, testApi } from "./local-http.mjs";
import { database, rawDatabase, withDatabaseScope } from "../../src/database/client.js";
import { wikiNext } from "../../src/knowledge/wiki-worker.js";
import { wikiHints } from "../../src/knowledge/wiki.js";
import { indexNext } from "../../src/knowledge/worker.js";

const api = await testApi();
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.port, process.env.W7_DB_PORT);
assert.equal(process.env.QWEN_BASE_URL, "http://127.0.0.1:39542/v1");
const owner = new pg.Pool({ connectionString: url.href });
process.env.DATABASE_URL = process.env.W7_WORKER_URL;
const { id: workspace } = await api("workspace");
const { id } = await api("knowledge/create", { name: "Wiki test" });
const root = "knowledge/" + id + "/";
const wiki = () => api(root + "wiki");
const edit = (op, args) => api(root + "wiki", { op, ...args });
const run = async () => {
  await wikiNext();
  const r = await wiki();
  if (r.state.error) console.log("deferred", r.state.error);
  return r;
};
const scan = async () => {
  while (await indexNext()) {}
};
const put = async (name, body) => {
  const path = name + ".md";
  const bytes = Buffer.from("# " + name + "\n" + body);
  if ((await api(root + "documents")).items.some((d) => d.path === id + "/" + path))
    await replaceSource(api, root, path, bytes);
  else await api(root + "upload?path=" + path, bytes);
  await scan();
};
const calls = [];
let mode;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const data = JSON.parse(Buffer.concat(chunks));
  const sample = JSON.parse(data.messages.at(-1).content)[0];
  calls.push(sample.title);
  if (mode === "rate") {
    res.writeHead(429);
    return res.end();
  }
  if (mode === "lost") {
    res.destroy();
    return;
  }
  if (mode === "changed") await put("Refund", "新修订");
  const content = JSON.stringify({
    title: sample.title,
    aliases: ["别名" + sample.title],
    facts: [{ source: sample.id, summary: "导航", quote: mode === "invalid" ? "不存在" : sample.body.slice(0, 35) }],
  });
  res.end(
    JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }], usage: { total_tokens: 123 } })
  );
});
server.listen(39542, "127.0.0.1");
await once(server, "listening");
try {
  await put("Refund", "原修订");
  await put("Service", "服务费");
  const config = {
    model: "qwen",
    endpoint: (await wiki()).models.find((m) => m.id === "qwen").endpoint,
    zone: "Asia/Shanghai",
    assist: true,
  };
  await edit("enable", config);
  await Promise.all([wikiNext(), wikiNext()]);
  assert.equal(calls.length, 1);
  await rawDatabase().query("SELECT workbench_scope.wiki_audit()");
  const first = await run();
  assert.equal(first.state.audit.issues, 0);
  assert.equal(first.pages.length, 2);
  assert.equal(Number(first.state.tokens), 246);
  const rename = { name: "Wiki renamed", enabled: true, models: [], bindings: [] };
  await api(root + "settings", await settingsFor(api, id, rename));
  await api(root + "sync", {});
  await scan();
  await edit("refresh");
  const unchanged = await run();
  assert.deepEqual(unchanged.pages.map((p) => p.version), first.pages.map((p) => p.version));
  assert.equal(calls.length, 2, "renaming a library must not bill a Wiki rebuild");
  const query = () =>
    withDatabaseScope({ workspaceId: workspace }, () => wikiHints(workspace, [id], "别名Refund", true));
  assert.ok((await query()).some((p) => p.hint.aliases.includes("别名Refund")));
  for (let day = 0; day < 7; day++) {
    await owner.query("UPDATE kb_wiki SET due=now()-interval '1 day' WHERE collection_id=$1", [id]);
    assert.equal((await run()).remaining, 0);
  }
  assert.equal(calls.length, 2);
  const page = first.pages.find((p) => p.content.title === "Refund");
  await edit("correct", { topic: page.topic, version: page.version, note: "人工批注", blocked: ["别名Refund"] });
  await put("Refund", "第2版");
  assert.equal((await wiki()).pages.length, 1);
  assert.ok(!(await query()).some((p) => p.hint.title === "Refund"));
  await edit("refresh");
  const updated = await run();
  assert.equal(calls.length, 3);
  const fresh = updated.pages.find((p) => p.content.title === "Refund");
  assert.equal(fresh.note, "人工批注");
  assert.deepEqual(fresh.content.aliases, []);
  const service = (await api(root + "documents")).items.find((d) => d.path.endsWith("/Service.md"));
  await api(root + "delete-file", { path: "Service.md", sourceToken: service.sourceToken });
  await scan();
  assert.equal((await wiki()).pages.length, 1);
  await edit("pause");
  assert.equal((await query()).length, 0);
  await put("Refund", "第3版");
  await edit("enable", config);
  for (const [type, reason] of [
    ["rate", "rate"],
    ["changed", "changed"],
    ["invalid", "invalid"],
    ["lost", "unknown"],
  ]) {
    mode = type;
    await edit("refresh");
    const result = await run();
    assert.equal(result.state.error, reason);
    assert.equal(result.pages.length, 0);
  }
  const n = calls.length;
  await owner.query("UPDATE kb_wiki SET due=now()-interval '1 day' WHERE collection_id=$1", [id]);
  await wikiNext();
  assert.equal(calls.length, n);
  mode = null;
  await edit("ack");
  await owner.query(
    "UPDATE kb_wiki SET lease=gen_random_uuid(),expires=now()-interval '1 second' WHERE collection_id=$1",
    [id]
  );
  await owner.query("UPDATE p5_model_credentials SET enabled=false WHERE workspace_id=$1 AND model='qwen'", [
    workspace,
  ]);
  try {
    assert.equal((await run()).state.error, "credentials");
  } finally {
    await owner.query("UPDATE p5_model_credentials SET enabled=true WHERE workspace_id=$1 AND model='qwen'", [
      workspace,
    ]);
  }
  await owner.query("INSERT INTO workbench_usage.budgets(workspace_id,limits) VALUES($1,$2)", [
    workspace,
    { monthTokens: 1 },
  ]);
  try {
    await edit("refresh");
    assert.equal((await run()).state.error, "budget");
  } finally {
    await owner.query("DELETE FROM workbench_usage.budgets WHERE workspace_id=$1", [workspace]);
  }
  assert.equal(calls.length, n);
  await edit("refresh");
  assert.equal((await run()).pages.length, 1);
  const {
    rows: [totals],
  } = await owner.query(
    "SELECT count(*)::int AS n,count(*) FILTER(WHERE outcome='unknown')::int AS unknown FROM workbench_usage.ledger WHERE wiki_id=$1",
    [id]
  );
  assert.deepEqual(totals, { n: calls.length, unknown: 1 });
  // Replacing a revision kept the note above. Adding a different document to
  // the very same topic slot must not inherit that note or its alias filter.
  await put("Refund-extra", "另一个文件");
  await edit("refresh");
  const changed = await run();
  assert.equal(changed.pages[0].topic, page.topic);
  assert.equal(changed.pages[0].note, null);
  assert.equal(changed.detached[0].note, "人工批注");
  await edit("correct", { topic: page.topic, version: changed.pages[0].version, note: "新组", blocked: [] });
  const other = await wiki();
  assert.equal(other.pages[0].note, "新组");
  await api(root + "wiki", { op: "dismiss", annotationId: other.pages[0].annotation_id }, 404);
  await edit("dismiss", { annotationId: other.detached[0].annotation_id });
  assert.equal((await wiki()).detached.length, 0);
  await api(root + "wiki", { op: "correct", topic: page.topic, version: page.version,
    note: "过期页面", blocked: [] }, 404);
  // Six documents in one topic prefix. Removing a first-group file moves
  // the sixth file into its slot. Reusing the old name creates a new ID.
  for (let i = 1; i <= 4; i++) await put("Refund-part" + i, "分组测试");
  await edit("refresh");
  await run();
  const six = await run();
  assert.equal(six.remaining, 0);
  const group = six.pages.find(p => p.docs.length === 5);
  await edit("correct", { topic: group.topic, version: group.version, note: "前五份", blocked: group.content.aliases });
  const firstSource = group.docs[0];
  const docs = (await api(root + "documents")).items;
  const removed = docs.find(d => d.id === firstSource.document_id);
  const path = removed.path.slice(id.length + 1);
  await api(root + "delete-file", { path, sourceToken: removed.sourceToken });
  await scan();
  await edit("refresh");
  const five = await run();
  assert.equal(five.pages.length, 1);
  assert.equal(five.pages[0].note, null);
  assert.ok(five.detached.some(a => a.note === "前五份"));
  await put(path.slice(0, -3), "同名新文档");
  await edit("refresh");
  await run();
  const recreated = await run();
  assert.equal(recreated.remaining, 0);
  assert.ok(recreated.pages.every(p => !p.note && p.content.aliases.length));
  assert.ok(recreated.detached.some(a => a.note === "前五份"));
  console.log("Wiki integration passed", totals);
} finally {
  server.close();
  await api(root + "remove", {});
  await owner.end();
  await rawDatabase().end();
}
