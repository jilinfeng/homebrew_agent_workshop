import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { withChrome } from "./chrome-session.mjs";
import { readFile, unlink, access, mkdir, writeFile, utimes, symlink } from "node:fs/promises";
import { join, dirname } from "node:path";
import pg from "pg";
import { processCleanup } from "../src/resources/cleanup.js";
import { testApi } from "./w7/local-http.mjs";

const { DATABASE_URL, W7_WORKER_URL, P1_DATA_DIR, BETTER_AUTH_URL:base } = process.env;
assert.equal(base,"http://127.0.0.1:39541");
for (const url of [DATABASE_URL,W7_WORKER_URL]) {
  assert.equal(new URL(url).hostname,"127.0.0.1");
  assert.equal(new URL(url).port,process.env.W7_DB_PORT);
}
assert.match(P1_DATA_DIR,/\/.w7-runs\/w7-test\.[^/]+\/data$/);
const db = new pg.Pool({connectionString:DATABASE_URL});
const worker = new pg.Pool({connectionString:W7_WORKER_URL});
const sql = async (text,values) => (await db.query(text,values)).rows;
let ordinary;
const api = await testApi(c => { ordinary=c; });
const { id:workspace } = await api("workspace");
await sql('INSERT INTO p1_workspaces(user_id) SELECT id FROM "user" ON CONFLICT DO NOTHING');
const [{id:other}] = await sql("SELECT id FROM p1_workspaces WHERE id<>$1 LIMIT 1",[workspace]);
const login = await fetch(base+"/api/admin/auth/sign-in/email",{method:"POST",
  headers:{origin:base,"content-type":"application/json"},body:JSON.stringify({email:"trace@example.test",password:process.env.W7_TEST_PASSWORD})});
assert.equal(login.status,200);
const cookie=login.headers.getSetCookie().map(s=>s.split(";")[0]).join("; ");
async function request(route,input,expected=200,auth=cookie,origin=base) {
  const res = await fetch(base+"/api/admin/resources/"+route,{method:input?"POST":"GET",
    headers:{cookie:auth,origin,"content-type":"application/json"},body:JSON.stringify(input)});
  const data = await res.json();
  assert.equal(res.status,expected,route+" "+JSON.stringify(data).slice(0,150));
  return data;
}
const preview = (kind,code) => request("preview",{workspace,kind},code);
const submit = (ticket,code) => request("cleanup",{...ticket,reason:"Synthetic test",confirm:true},code);
const latest = async () => (await request("retention?workspace="+workspace)).history[0];
const old = new Date(Date.now()-110*86400000);
async function file(...parts) {
  const path=join(P1_DATA_DIR,...parts);
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,"test");
  await utimes(path,old,old);
  return path;
}
async function check(kind,removed=1) {
  const plan = await preview(kind);
  assert.equal(plan.items.length,removed,kind);
  assert.equal((await submit(plan)).id,plan.id);
  await Promise.all([processCleanup(worker),processCleanup(worker)]);
  const result = await latest();
  assert.equal(result.status,"completed",kind);
  assert.equal(result.removed,removed);
  assert.equal(result.bytes,plan.bytes);
  assert.equal((await submit(plan)).id,plan.id);
}
try {
  await request("preview",{workspace,kind:"images"},401,ordinary);
  await request("preview",{workspace,kind:"images"},403,cookie,"https://invalid.test");
  await request("preview",{workspace,kind:"../files"},400);
  const initial=await request("retention");
  const save = {version:initial.version,days:{...initial.days,images:28},reason:"Test policy"};
  await request("retention",{...save,days:{...save.days,images:0}},400);
  const first=await file("chat-images",workspace,"a".repeat(64));
  const foreign=await file("chat-images",other,"a".repeat(64));
  const original=await preview("images");
  await access(first);
  await submit({...original,workspace:other},400);
  await submit({...original,digest:"a".repeat(64)},400);
  await request("retention",save);
  await request("retention",save,409);
  await submit(original,409);
  const stale=await preview("images");
  await submit(stale);
  await writeFile(first,"changed");
  await processCleanup(worker);
  assert.equal((await latest()).status,"stale");
  await access(first);
  await utimes(first,old,old);
  await symlink(foreign,join(dirname(first),"c".repeat(64)));
  console.log("Policy versions, authorization, signatures, stale preview passed");

  const s=randomUUID(),run=randomUUID(),temp=randomUUID(),protectedTemp=randomUUID();
  await sql("INSERT INTO p1_sessions(id,workspace_id,title,temporary,updated_at,session_file) VALUES ($1,$2,'ordinary',false,$3,$4),($5,$2,'temporary',true,$3,null),($6,$2,'protected',true,$3,null)",
    [s,workspace,old,['pi',workspace,s,run,'sessions','live.jsonl'].join('/'),temp,protectedTemp]);
  await sql("INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt,status,created_at) VALUES($1,$2,$3,'qwen','zh-CN','synthetic','queued',$4)",[run,workspace,s,old]);
  await preview("images",409);
  await sql("UPDATE p1_runs SET status='completed',resource_active=true WHERE id=$1",[run]);
  const shared=await file("chat-images",workspace,"b".repeat(64));
  await sql("INSERT INTO p1_chat_images(run_id,workspace_id,position,name,mime_type,sha256,byte_size,file_scope,file_path) VALUES($1,$2,1,'test.png','image/png',$3,4,'workspace','test.png')",[run,workspace,"b".repeat(64)]);
  const newlyReferenced = await preview("images");
  await submit(newlyReferenced);
  await sql("UPDATE p1_chat_images SET sha256=$1 WHERE run_id=$2",["a".repeat(64),run]);
  await processCleanup(worker);
  assert.equal((await latest()).status,"stale");
  await access(first);
  await sql("UPDATE p1_chat_images SET sha256=$1 WHERE run_id=$2",["b".repeat(64),run]);
  await check("images");
  await assert.rejects(access(first),{code:"ENOENT"});
  await access(foreign);await access(shared);

  const live=await file("pi",workspace,s,run,"sessions","live.jsonl");
  const abandoned=await file("pi",workspace,s,randomUUID(),"sessions","old.jsonl");
  const interrupted = await preview("runtime");
  await submit(interrupted);
  const connection = await worker.connect();
  await connection.query("BEGIN");
  await connection.query("SELECT workbench_scope.claim_cleanup()");
  await connection.query("ROLLBACK");
  connection.release();
  await processCleanup(worker);
  assert.equal((await latest()).status,"completed");
  await access(live);
  await assert.rejects(access(abandoned),{code:"ENOENT"});
  const input=randomUUID();
  await sql("UPDATE p1_runs SET input_artifacts=ARRAY[$2::uuid] WHERE id=$1",[run,input]);
  const pinned=await file("artifacts",workspace,run,input);
  await file("artifacts",workspace,"automation",randomUUID(),randomUUID());
  await check("artifacts");await access(pinned);
  await sql("INSERT INTO p5_chat_artifact_staging(id,workspace_id,run_id,session_id,operation_id,name,content,size,sha256,position,staged_at) VALUES(gen_random_uuid(),$1,$2,$3,'test','test.md','test',4,$4,0,$5)",[workspace,run,s,"a".repeat(64),old]);
  await check("staging");
  const [{id:ledger}] = await sql("INSERT INTO workbench_usage.ledger(workspace_id,run_type,run_id,operation_id,cycle,metric,state,charged_tokens,settled_at,context_trace) VALUES($1,'chat',$2,gen_random_uuid(),current_date,'model','settled',331,$3,'{}') RETURNING id",[workspace,run,old]);
  // A worker may only finish a claim in its original transaction, and cannot
  // substitute the latest rows for the approved preview after a change.
  const tracePlan = await preview("traces");
  await submit(tracePlan);
  const finish = "SELECT workbench_scope.finish_cleanup($1,'completed',$2,1,$3)";
  await assert.rejects(worker.query(finish,[tracePlan.id,"[]",0]),{code:"42501"});
  await sql("UPDATE workbench_usage.ledger SET context_trace='{\"messages\":2}' WHERE id=$1",[ledger]);
  const changed = await worker.connect();
  try {
    await changed.query("BEGIN");
    const {rows:[{job}]} = await changed.query("SELECT workbench_scope.claim_cleanup() AS job");
    const items = job.snapshot.items;
    await assert.rejects(changed.query(finish,[job.id,JSON.stringify(items),items[0].bytes]),{code:"40001"});
  } finally {
    await changed.query("ROLLBACK");
    changed.release();
  }
  await processCleanup(worker);
  assert.equal((await latest()).status,"stale");
  await check("traces");
  assert.deepEqual(await sql("SELECT charged_tokens,context_trace FROM workbench_usage.ledger WHERE id=$1",[ledger]),[{charged_tokens:"331",context_trace:null}]);
  const oldRun=randomUUID(), memoryRun=randomUUID();
  for (const [session,id] of [[temp,oldRun],[protectedTemp,memoryRun]]) {
    await sql("INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt,status,created_at) VALUES($1,$2,$3,'qwen','zh-CN','synthetic','completed',$4)",[id,workspace,session,old]);
    await sql("INSERT INTO p1_events(workspace_id,run_id,seq,payload) VALUES($1,$2,1,'{}')",[workspace,id]);
  }
  await sql("INSERT INTO p3_memories(workspace_id,kind,hash,evidence) VALUES($1,'fact',$2,ARRAY[$3::uuid])",[workspace,'e'.repeat(64),memoryRun]);
  // Rehearse restoring the same synthetic database and both file categories
  // into fresh destinations. The test harness owns the ephemeral container.
  const container = process.env.STORAGE_TEST_DB;
  assert.match(container,/^[a-f0-9]{64}$/);
  const docker = (...args) => execFileSync("docker",["exec",container,...args]);
  const orphan = await file("artifacts",workspace,run,randomUUID());
  const obsolete = await file("pi",workspace,s,randomUUID(),"sessions","retired.jsonl");
  const targets = [orphan,obsolete,shared,foreign,pinned,live];
  const digest = async path => createHash("sha256").update(await readFile(path)).digest("hex");
  const hashes = await Promise.all(targets.map(digest));
  const backup = join(dirname(P1_DATA_DIR),"before.tar");
  const restored = join(dirname(P1_DATA_DIR),"restored");
  execFileSync("tar",["-cf",backup,"-C",P1_DATA_DIR,"."]);
  docker("pg_dump","-U","postgres","-Fc","-f","/tmp/before.dump","postgres");
  await check("artifacts");
  await check("runtime");
  await assert.rejects(access(orphan),{code:"ENOENT"});
  await assert.rejects(access(obsolete),{code:"ENOENT"});
  await check("temporary");
  await mkdir(restored);
  execFileSync("tar",["-xf",backup,"-C",restored]);
  assert.deepEqual(await Promise.all(targets.map(path=>digest(path.replace(P1_DATA_DIR,restored)))),hashes);
  docker("createdb","-U","postgres","restore_test");
  docker("pg_restore","-e","-U","postgres","-d","restore_test","/tmp/before.dump");
  const counts = docker("psql","-XqAt","-U","postgres","-d","restore_test","-c",
    `SELECT (SELECT count(*) FROM p1_sessions WHERE id='${temp}'),
      (SELECT count(*) FROM p1_runs WHERE id='${oldRun}'),
      (SELECT count(*) FROM p1_events WHERE run_id='${oldRun}'),
      (SELECT charged_tokens FROM workbench_usage.ledger WHERE id='${ledger}')`);
  assert.equal(counts.toString().trim(),"1|1|1|331");
  console.log("Restored session, run, event, ledger and six file digests verified");
  assert.deepEqual(await sql("SELECT count(*) FROM p1_sessions WHERE id=ANY($1)",[[s,protectedTemp]]),[{count:"2"}]);
  assert.equal((await preview("temporary")).items.length,0);
  assert.equal((await sql("SELECT * FROM p1_events WHERE run_id=$1",[oldRun])).length,0);
  assert.equal((await sql("SELECT * FROM p3_memories WHERE evidence @> ARRAY[$1::uuid]",[memoryRun])).length,1);
  assert.equal((await sql("SELECT * FROM workbench_admin.audit WHERE action='storageResult'")).length,11);
  // Simulate process loss after the first unlink and before the DB commit.
  const lost = await file("chat-images",workspace,"0".repeat(64));
  const kept = await file("chat-images",workspace,"1".repeat(64));
  const pending = await preview("images");
  assert.equal(pending.items.length,2);
  await submit(pending);
  const interruptedClient = await worker.connect();
  await interruptedClient.query("BEGIN");
  await interruptedClient.query("SELECT workbench_scope.claim_cleanup()");
  await worker.query("SELECT workbench_scope.begin_file_cleanup($1)",[pending.id]);
  await unlink(lost);
  await interruptedClient.query("ROLLBACK");
  interruptedClient.release();
  await processCleanup(worker);
  assert.equal((await latest()).status,"interrupted");
  await access(kept);
  await check("images");
  console.log("Changed manifest, unclaimed finish and post-unlink interruption verified");
  const expired = await file("chat-images",workspace,"d".repeat(64));
  await submit(await preview("images"));
  await sql("UPDATE workbench_resource.cleanups SET previewed=now()-interval '11 minutes' WHERE status='pending'");
  await processCleanup(worker);
  assert.equal((await latest()).status,"stale");
  await access(expired);
  const page = await fetch(base+"/admin/resources?workspace="+workspace,{headers:{cookie}});
  assert.match(await page.text(),/清理预览与执行/);
  if (process.env.P5_TEST_CHROME) {
    const proc = spawn(process.execPath,["src/orchestrator/run-worker.js"],{
      env:{...process.env,DATABASE_URL:process.env.W7_WORKER_URL},stdio:"inherit",
    });
    try {
      await withChrome(base,async ({call,evaluate,wait}) => {
        for (const part of cookie.split("; ")) {
          const pos = part.indexOf("=");
          await call("Network.setCookie",{url:base,name:part.slice(0,pos),value:part.slice(pos+1),path:"/",httpOnly:true});
        }
        await call("Page.navigate",{url:base+"/admin/resources?workspace="+workspace});
        await wait(()=>evaluate("!!document.querySelector('.retention select:enabled')"),"retention form");
        await evaluate(`const select=document.querySelector(".retention select");select.value="images";select.dispatchEvent(new Event("change",{bubbles:true}))`);
        await wait(()=>evaluate('document.querySelector(".retention select").value==="images"'),"image option");
        await evaluate('document.querySelector(".retention .admin-secondary").click()');
        await wait(()=>evaluate('!!document.querySelector(".cleanup-preview form")'),"file preview").catch(async error=>{
          console.log(await evaluate('document.querySelector(".retention").innerText.slice(0,250)'));
          throw error;
        });
        await evaluate('window.confirm=()=>false;document.querySelector(".cleanup-preview input").value="QA";document.querySelector(".cleanup-preview button").click()');
        await access(expired);
        assert.equal((await latest()).status,"stale");
        await evaluate('window.confirm=()=>true;document.querySelector(".cleanup-preview button").click()');
        await wait(()=>evaluate('document.querySelector(".cleanup-history p")?.textContent.includes("已完成")'),"worker completion");
        await assert.rejects(access(expired),{code:"ENOENT"});
        await access(shared);await access(foreign);
        console.log("Browser preview, cancel, confirm, Worker polling and result refresh passed");
      });
    } finally {
      if (proc.exitCode === null) { const exited=once(proc,"exit");proc.kill();await exited; }
    }
  }
  console.log("All six cleanup types, concurrent claims, idempotence, referenced files, ledger and audit passed");
} finally {
  await db.end();
  await worker.end();
}
