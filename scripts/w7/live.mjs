// Explicit online evaluation against an isolated test workspace, never run in CI.
import assert from "node:assert/strict";
import pg from "pg";
import { template } from "../../src/knowledge/wiki.js";
import { modelProfile } from "../../src/agent-runtime/pi-session.js";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { settingsFor, testApi, until } from "./local-http.mjs";

const [dataset, operation = "prepare", from = "1", to = from] = process.argv.slice(2);
assert.ok(["vue", "holdout"].includes(dataset));
const api = await testApi();
const experiment = process.env.W7_EXPERIMENT;
assert.match(experiment ?? "", /^[a-zA-Z0-9_-]{1,64}$/, "Set a fresh W7_EXPERIMENT name");
const dir = ".w7-runs/" + experiment + "/" + dataset;
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const name = "W7 validation " + dataset;
const path = dir + "/library";
const read = async (file) => JSON.parse(await readFile(file, "utf8"));
await mkdir(dir, { recursive: true });
if (operation === "prepare") {
  const { id } = await api("knowledge/create", { name });
  await writeFile(path, id, { flag: "wx" });
  const root = "knowledge/" + id + "/";
  await api(root + "settings", await settingsFor(api, id, { name, enabled: true, models: ["glm"], bindings: [] }));
  const put = (file, data) => api(root + "upload?path=" + encodeURIComponent(file), data);
  if (dataset === "vue") {
    const docs = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          `
from verify import open_verified,ARCHIVES,load_inputs
import json
with open_verified(ARCHIVES/"W7-GLM.zip") as z:
    index,qs,anchors=load_inputs(z)
    print(json.dumps({key:z.read("corpus/"+key+".md").decode() for key in index.descriptions},ensure_ascii=False))
`,
        ],
        { cwd: "scripts/w7", maxBuffer: 10 * 1024 ** 2 }
      )
    );
    for (const [key, source] of Object.entries(docs)) await put(key + ".md", Buffer.from(source));
  } else {
    for (const [file, meta] of Object.entries(await read(".w7-runs/holdout/manifest.json"))) {
      const data = await readFile(".w7-runs/holdout/corpus/" + file);
      assert.equal(createHash("sha256").update(data).digest("hex"), meta.sha256);
      await put(file, data);
    }
  }
  const ready = await until(
    async () => (await api("knowledge/list")).find((c) => c.id === id && !c.pending && !c.running),
    600000
  );
  console.log("Indexed", ready.ready, ready.total);
  assert.equal(ready.ready, dataset === "vue" ? 131 : 100);

  await until(async () => (await api("knowledge/list")).some((c) => c.id === id && !c.pending && !c.running), 600000);
} else {
  const id = await readFile(path, "utf8");
  const root = "knowledge/" + id + "/";
  const library = (await api("knowledge/list")).find((c) => c.id === id);
  assert.equal(library.name, name);
  assert.equal(library.ready, dataset === "vue" ? 131 : 100);
  if (operation === "wiki") {
    const opts = await api(root + "wiki");
    assert.ok(!opts.state?.uncertain && !opts.state?.running, "Check unfinished Wiki call");
    assert.ok(!["budget", "rate"].includes(opts.state?.error), "Evaluation stopped");
    await api(root + "wiki", {
      op: "enable",
      model: "glm",
      endpoint: opts.models.find((m) => m.id === "glm").endpoint,
      zone: "Asia/Shanghai",
      assist: true,
    });
  } else {
    assert.ok(["B", "C"].includes(operation));
    const db = new URL(process.env.DATABASE_URL);
    assert.equal(db.hostname, "127.0.0.1");
    assert.equal(db.port, process.env.W7_DB_PORT);
    const pool = new pg.Pool({ connectionString: db.href, allowExitOnIdle: true });
    const { rows: sources } = await pool.query(
      "SELECT path,revision_id,version->>'sha256' AS hash FROM kb_documents WHERE collection_id=$1 ORDER BY path",
      [id]
    );
    assert.equal(sources.length, library.ready);
    assert(sources.every(s => typeof s.hash === "string" && /^[0-9a-f]{64}$/.test(s.hash)), "Missing document hash");
    const wiki = await api(root + "wiki");
    const assist = operation === "C";
    assert.equal(Boolean(wiki.state?.enabled && wiki.state?.assist && wiki.canAssist), assist, "Wiki arm mismatch");
    if (assist) {
      assert.ok(!wiki.state.error && wiki.remaining === 0 && wiki.pages.length > 0, "Wiki build incomplete");
    }
    const pages = wiki.pages.map((p) => p.version).sort();
    const {
      rows: [limits],
    } = await pool.query(
      "SELECT limits FROM workbench_usage.budgets WHERE workspace_id=(SELECT workspace_id FROM kb_collections WHERE id=$1)",
      [id]
    );
    const conditions = { template, workspaceBudget: limits?.limits ?? null };
    const questions =
      dataset === "vue"
        ? (await readFile("docs/plan/W7-评测基线/questions.txt", "utf8"))
            .trim()
            .split("\n")
            .map((s) => s.split("|")[1])
        : await read(".w7-runs/holdout/blind.json");
    assert.ok(
      Number.isInteger(+from) && Number.isInteger(+to) && +from >= 1 && +from <= +to && +to <= questions.length
    );
    const profile = modelProfile("glm");
    const config = {
      commit: process.env.W7_REVISION || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      dataset,
      id,
      corpus: hash(sources),
      // Independent of revision IDs generated when importing a fresh library.
      corpusContent: hash(sources.map(s => [s.path, s.hash]).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)),
      questions: hash(questions),
      model: profile.id,
      endpoint: hash(profile.baseUrl),
      concurrency: 1,
      evidenceBytes: 32000,
      blocks: 16,
    };
    const selection = process.env.EVAL_ITEMS?.split(",");
    if (selection) {
      assert(dataset==="vue" && operation==="B");
      const catalog=await read("src/admin/evaluation-catalog.json");
      const content=sources.map(s=>[s.path.split("/").at(-1),s.hash]).sort(([a],[b])=>a<b?-1:a>b?1:0);
      config.corpusContent=hash(content);
      assert.equal(config.questions,catalog.knowledge.questions);
      if(config.corpusContent!==catalog.knowledge.corpusContent) {
        await writeFile(dir+"/source-check.json",JSON.stringify(content));
        throw Error("Indexed corpus differs from frozen inputs");
      }
    }
    async function freeze(file, value) {
      try {
        await writeFile(dir + "/" + file, JSON.stringify(value), { flag: "wx" });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        assert.deepEqual(await read(dir + "/" + file), value, "Experiment changed. Choose a fresh W7_EXPERIMENT.");
      }
    }
    await freeze("config.json", config);
    await freeze("conditions.json", conditions);
    await freeze(operation + ".json", { assist, pages });
    for (let i = Number(from); i <= Number(to); i++) {
      const item=String(i).padStart(2,"0");
      if(selection && !selection.includes(item))continue;
      if(selection) await writeFile(".w7-runs/"+experiment+"/current",item);
      const out = dir + "/" + operation + i + ".json";
      const prior = await read(out).catch((e) => {
        if (e.code !== "ENOENT") throw e;
        return null;
      });
      if (prior) {
        assert.equal(prior.status, "completed", "Do not overwrite a failed trial");
        assert.equal(prior.i, i);
        assert.ok(assist ? prior.hints.every((version) => pages.includes(version)) : !prior.hints.length);
        continue;
      }
      const {
        rows: [active],
      } = await pool.query("SELECT enabled AND assist AS on_route,error FROM kb_wiki WHERE collection_id=$1", [id]);
      assert.equal(Boolean(active?.on_route), assist);
      assert.ok(!["budget", "rate"].includes(active?.error));
      async function verifySnapshot() {
        const { rows } = await pool.query(
          "SELECT path,revision_id,version->>'sha256' AS hash FROM kb_documents WHERE collection_id=$1 ORDER BY path",
          [id]
        );
        assert.equal(hash(rows), config.corpus, "Corpus changed during run");
        const versions = await pool.query("SELECT version FROM kb_pages WHERE collection_id=$1", [id]);
        assert.deepEqual(versions.rows.map((p) => p.version).sort(), pages, "Wiki pages changed during run");
      }
      await verifySnapshot();
      const intent = out + ".started";
      const chat = randomUUID(),
        runId = randomUUID();
      const start = Date.now();
      await writeFile(intent, JSON.stringify({ runId, chat, start }), { flag: "wx" });
      let r;
      try {
        await api("chat", {
          id: chat,
          runId,
          model: "glm",
          prompt: questions[i - 1],
          locale: "zh-CN",
          knowledge: { mode: "only", ids: [id] },
        });
        r = await until(async () => {
          const run = (await api("workbench/chats/" + chat)).runs.find((t) => t.id === runId);
          return run && !["queued", "running"].includes(run.status) && run;
        }, 300000);
      } catch (error) {
        await writeFile(out, JSON.stringify({ i, runId, status: "unknown", ms: Date.now() - start }), {
          flag: "wx",
          mode: 0o600,
        });
        throw error;
      }
      const {
        rows: [trace],
      } = await pool.query("SELECT kb_state->'wiki' AS hints,kb_state->'trace' AS tools FROM p1_runs WHERE id=$1", [runId]);
      const hints = (trace.hints ?? []).map((h) => h.version);
      const record = {
        hints,
        tools: trace.tools,
        i,
        runId,
        answer: r.answer,
        status: r.status,
        error: r.error,
        ms: Date.now() - start,
        usage: r.usage,
        refs: r.knowledgeRefs,
      };
      console.log(
        i,
        r.status,
        r.error,
        record.ms,
        r.knowledgeRefs?.filter((b) => b.cited).length,
        r.answer?.slice(0, 80)
      );
      await writeFile(out, JSON.stringify(record), { flag: "wx" });
      if (r.status !== "completed") throw new Error("Stopped on failed run");
      await verifySnapshot();
      if(selection){
        const relay=new URL(process.env.EVAL_RELAY);
        assert.equal(relay.hostname,"127.0.0.1");
        const done=await fetch(relay.href+"/finish/"+item,{method:"POST",redirect:"error"});
        assert(done.ok);
      }
      assert.ok(assist ? hints.every((version) => pages.includes(version)) : !hints.length, "Unexpected Wiki hints");
    }
  }
}
