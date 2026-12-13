import { LocalKnowledgeProvider } from "../../src/knowledge/providers.js";
import { inspectSources, inspection } from "../../src/knowledge/inspection.js";
// Use only an isolated migrated test cluster with two disposable accounts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { database, rawDatabase, withDatabaseScope } from "../../src/database/client.js";
import { changeCollection, collection, collections, sourceToken, createCollection, replacementTarget, writeSource } from "../../src/knowledge/catalog.js";
import { documents, search, readBlocks } from "../../src/knowledge/query.js";
import { indexNext } from "../../src/knowledge/worker.js";
import { createProject, projectFile, projectFileRoot } from "../../src/workbench/projects/projects.js";

const env = process.env;
const root = resolve(env.P1_DATA_DIR);
assert.ok(root.startsWith(resolve(".w7-runs") + "/") && /\/(tests|w7-test\.[a-zA-Z0-9]+)\/data$/u.test(root));
const url = new URL(env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.port, env.W7_DB_PORT);
function connection(role) {
  const db = new URL(url);
  db.username = "workbench_" + role;
  db.password = env["WORKBENCH_" + role.toUpperCase() + "_DB_PASSWORD"];
  return db.href;
}

if (process.argv[2] === "worker") {
  env.DATABASE_URL = connection("worker");
  if (process.argv[3] === "crash") {
    const { rowCount } = await rawDatabase().query("SELECT * FROM workbench_scope.claim_kb()");
    assert.equal(rowCount, 1);
  } else {
    for (let i = 0; i < 40 && (await indexNext()); i++) assert.ok(i < 39, "queue never drained");
  }
  await rawDatabase().end();
} else {
  const owner = new pg.Pool({ connectionString: url.href });
  env.DATABASE_URL = connection("web");
  try {
    await verify(owner);
  } finally {
    await owner.end();
    await rawDatabase().end();
  }
}

async function verify(owner) {
  const worker = (mode = "run") =>
    promisify(execFile)(process.execPath, [process.argv[1], "worker", mode], {
      env: { ...env, DATABASE_URL: url.href },
    });
  const user = async (email) => {
    const {
      rows: [{ id: userId }],
    } = await owner.query('SELECT id FROM "user" WHERE email=$1', [email]);
    const workspaceId = await withDatabaseScope(
      { userId },
      async () => (await database().query("SELECT workbench_scope.ensure_workspace() AS id")).rows[0].id
    );
    return { userId, workspaceId };
  };
  const a = await user("a@example.test");
  const b = await user("b@example.test");
  const w = a.workspaceId;
  const run = randomUUID();
  await withDatabaseScope(a, async () => {
    const { id } = await createCollection(w, { name: "收录测试", directory: run });
    const put = (file, value, token) => writeSource(w, id, file, Buffer.from(value), token);
    await put("docs/制度.md", "# 星桥\n冷链免收两次。");
    await put("空.md", "");
    await put("无效.md", "\0");
    await assert.rejects(put("docs/制度.md", "误覆盖"), /fileExists/);
    await assert.rejects(put("../越界.md", "x"), /invalidProjectPath/);
    const folder = join(root, "knowledge", w, run);
    await writeFile(join(folder, "大.md"), "");
    await truncate(join(folder, "大.md"), 32 * 1024 * 1024 + 1);
    await withDatabaseScope(b, async () => {
      assert.deepEqual(await collections(w), []);
      await assert.rejects(search(b.workspaceId, id, "冷链"), /knowledgeSourceUnavailable/);
      await assert.rejects(writeSource(b.workspaceId, id, "x.md", Buffer.from("x")), /knowledgeSourceUnavailable/);
    });
    await owner.query("INSERT INTO workbench_resource.policies(workspace_id,limits) VALUES($1,$2)", [
      w,
      { storageBytes: 1 },
    ]);
    try {
      await assert.rejects(put("quota.md", "费用"), /resourceStorageFull/);
    } finally {
      await owner.query("DELETE FROM workbench_resource.policies WHERE workspace_id=$1", [w]);
    }
    await worker("crash");
    await owner.query("UPDATE kb_jobs SET expires=now()-interval '1 second' WHERE lease IS NOT NULL");
    await worker();
    const list = await documents(w, id);
    assert.equal(list.length, 4, JSON.stringify(await collections(w)));
    assert.deepEqual(
      list
        .map((d) => d.issue)
        .filter(Boolean)
        .sort(),
      ["emptyDocument", "fileTooLarge", "invalidEncoding"]
    );
    await inspectSources(w, id, "冷链免收两次");
    await worker();
    assert.deepEqual((await inspection(w, id)).counts, { failed: 2, skipped: 1, hit: 1 });
    await withDatabaseScope(b, async () => {
      await assert.rejects(inspection(b.workspaceId, id), /knowledgeSourceUnavailable/);
    });
    await put("长文.md", "甲".repeat(1363) + "特殊例外约定" + "乙".repeat(12000) + "尾部条款");
    await inspectSources(w, id, "特殊例外约定");
    await worker();
    const match = (await inspection(w,id)).rows.find(d => d.path.endsWith("长文.md"));
    assert.equal(match.matches, 1);
    const last = (await search(w, id, "尾部条款")).hits[0];
    assert.ok(last.ordinal > 0);
    assert.match((await readBlocks(w,last)).blocks[0].body, /尾部条款/);
    const longDoc = (await documents(w,id)).find(d=>d.id === last.document_id);
    await writeSource(w,id,"长文.md",null,longDoc.sourceToken);
    await worker();
    const first = (await search(w, id, "冷链免收")).hits[0];
    assert.equal(first.path, run + "/docs/制度.md");
    assert.match((await readBlocks(w, first)).blocks[0].body, /两次/);
    for (let i = 0; i < 3; i++) await changeCollection(w, id, "sync", {});
    await Promise.all([worker(), worker()]);
    assert.equal((await search(w, id, "冷链")).hits[0].revision_id, first.revision_id);
    const original = list.find((d) => d.id === first.document_id);
    const target = await replacementTarget(w, id, "docs/制度.md");
    assert.equal(original.sourceToken, target.token);
    await assert.rejects(writeSource(w, id, "docs/制度.md", null), /knowledgeSourceConflict/);
    await put("docs/制度.md", "# 规则\n冷链免收三次", target.token);
    const staleMutations = async () => {
      await assert.rejects(writeSource(w, id, "docs/制度.md", null, original.sourceToken), /knowledgeSourceConflict/);
      await assert.rejects(put("docs/制度.md", "误覆盖", target.token), /knowledgeSourceConflict/);
    };
    await staleMutations();
    await assert.rejects(readBlocks(w, first), /knowledgeSourceUnavailable/);
    assert.equal((await search(w, id, "冷链")).hits.length, 0);
    await worker();
    assert.equal((await inspection(w, id)).counts.miss, 1);
    await staleMutations();
    const second = (await search(w, id, "三次")).hits[0];
    assert.notEqual(first.revision_id, second.revision_id);
    await rename(join(folder, "docs/制度.md"), join(folder, "新制度.md"));
    await assert.rejects(readBlocks(w, second), /knowledgeSourceUnavailable/);
    await changeCollection(w, id, "sync", {});
    await worker();
    const moved = (await search(w, id, "冷链")).hits[0];
    const movedDoc = (await documents(w, id)).find((d) => d.id === moved.document_id);
    await writeSource(w, id, "新制度.md", null, movedDoc.sourceToken);
    await assert.rejects(readBlocks(w, moved), /knowledgeSourceUnavailable/);
    await worker();
    assert.equal((await documents(w, id)).length, 3);
    for (const d of list.filter((doc) => doc.issue)) {
      assert.ok(d.sourceToken, "failed and oversized uploads must remain deletable");
      await writeSource(w, id, d.path.slice(run.length + 1), null, d.sourceToken);
    }
    await put("a.md", "# " + "a".repeat(179) + "😀\n边界标题");
    await put("bad.md", "模拟单份文档异常");
    await put("zz.md", "后续可检索");
    await owner.query(`
      CREATE FUNCTION w7_test_bad_block() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.body = '模拟单份文档异常' THEN RAISE EXCEPTION 'invalid JSON' USING ERRCODE='22P02'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER w7_test_bad_block BEFORE INSERT ON kb_blocks FOR EACH ROW EXECUTE FUNCTION w7_test_bad_block();
    `);
    try {
      await worker();
      assert.equal((await documents(w, id)).find((d) => d.path.endsWith("/bad.md")).issue, "invalidDocument");
    } finally {
      await owner.query("DROP TRIGGER w7_test_bad_block ON kb_blocks; DROP FUNCTION w7_test_bad_block()");
    }
    assert.equal((await search(w, id, "后续可检索")).hits.length, 1);
    assert.equal((await search(w, id, "边界标题")).hits.length, 1);
    assert.equal((await collections(w)).find((row) => row.id === id).error, null);
    await put("并发.md", "过期条款");
    // Hold the promotion lock and change bytes outside the application while the worker is waiting.
    const blocker = await owner.connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1,421809))", [w]);
    const indexing = worker();
    try {
      const deadline = Date.now() + 10000;
      while (!(await owner.query("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rowCount) {
        if (Date.now() > deadline) throw new Error("Worker did not reach promotion");
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      await writeFile(join(folder, "并发.md"), "生效条款");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    await indexing;
    assert.equal((await search(w, id, "过期")).hits.length, 0);
    const active = (await search(w, id, "生效")).hits[0];
    assert.equal(active.snippet, "生效条款");
    const current = (await collections(w)).find((row) => row.id === id);
    const disable = { name: run, enabled: false, bindings: [], models: [], settingsVersion: current.settingsVersion };
    await changeCollection(w, id, "settings", disable);
    await assert.rejects(changeCollection(w, id, "settings", { ...disable, enabled: true }), /knowledgeSettingsConflict/);
    await assert.rejects(readBlocks(w, active), /knowledgeSourceUnavailable/);
    await changeCollection(w, id, "remove", {});
    await rm(folder, { recursive: true });
    const provider = new LocalKnowledgeProvider(w);
    const library = await createCollection(w, { name: "分页测试", directory: run });
    await mkdir(folder, { recursive: true });
    for (const size of [100, 200]) {
      await Promise.all(Array.from({length:100}, (_,i) => writeFile(
        join(folder, String(size+i) + (i%2 ? ".txt" : ".md")), "分页样本")));
      await changeCollection(w, library.id, "sync", {});
      await worker();
      const all = [];
      let cursor = 0;
      do {
        const page = await provider.listDocuments(library.id,cursor);
        assert.equal(page.items.length,50);
        all.push(...page.items);
        cursor = page.next;
      } while (cursor !== null);
      assert.equal(new Set(all.map(d=>d.id)).size,size);
      assert.deepEqual(all.map(d=>d.path), all.map(d=>d.path).sort());
      const bytes = value => Buffer.byteLength(JSON.stringify(value));
      // Reproduce the old unpaged metadata query on exactly the same snapshot.
      async function unpaged() {
        await collection(w,library.id);
        const {rows} = await database().query(
          `SELECT id,revision_id,path,size,state,issue,coverage,updated_at,version
           FROM kb_documents WHERE workspace_id=$1 AND collection_id=$2 ORDER BY path`,[w,library.id]);
        return rows.map(({version,...doc})=>({...doc,sourceToken:sourceToken(library.id,doc.path,version)}));
      }
      assert.deepEqual(await unpaged(),all);
      for (const offset of [null,0,50]) {
        const timings = [];
        let page;
        for (let i=0; i<20; i++) {
          const start = performance.now();
          page = offset===null ? await unpaged() : await provider.listDocuments(library.id,offset);
          timings.push(performance.now()-start);
        }
        timings.sort((a,b)=>a-b);
        console.log("list", {size,offset,fullBytes:bytes(all),pageBytes:bytes(page),
          p50:timings[9].toFixed(2),p95:timings[18].toFixed(2)});
      }
      await inspectSources(w,library.id,"分页样本");
      await worker();
      const last = await inspection(w,library.id,size-25);
      assert.equal(last.counts.hit,size/2); // Unsupported .txt files remain visible without evidence.
      assert.equal(last.rows.length,25);
      assert.equal(last.rows[0].document_id,all[size-25].id);
      assert.equal((await inspection(w,library.id,size)).rows.length,0);
    }
    await writeFile(join(folder,"100.md"),"已修改");
    const stale = await inspection(w,library.id);
    assert.equal(stale.counts.hit,100);
    assert.equal(stale.rows[0].status,"unchecked");
    assert.equal(stale.rows[0].ordinal,null);
    await changeCollection(w,library.id,"remove",{});
    await rm(folder,{recursive:true});
    for (const git of [false, true]) {
      const p = await createProject(w, {
        name: run + git,
        git,
        files: [{ path: "docs/项目.md", content: "主线内容" }],
      });
      const c = await createCollection(w, { name: "项目", projectId: p.id, directory: "docs" });
      if (git) {
        const project = { ...p, workspace_id: w };
        const draft = projectFileRoot(project, randomUUID());
        await mkdir(draft, { recursive: true });
        await writeFile(join(draft, "草稿.md"), "秘密草稿");
        await writeFile(join(projectFileRoot(project, null), "docs/项目.md"), "未提交修改");
      }
      await worker();
      const hit = (await search(w, c.id, "主线")).hits[0];
      assert.equal(hit.snippet, "主线内容");
      assert.equal((await search(w, c.id, "秘密草稿")).hits.length, 0);
      if (!git) {
        await projectFile(w, p.id, "docs/项目.md", null, { content: "周报" });
        await assert.rejects(readBlocks(w, hit), /knowledgeSourceUnavailable/);
        await worker();
        assert.equal((await search(w, c.id, "周报")).hits.length, 1);
      }
      await changeCollection(w, c.id, "remove", {});
    }
    console.log("W7.1 tenant isolation, lifecycle, recovery, quotas, Git and project sync OK");
  });
}
