import { measureMeter } from "./meter-bench.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { rawDatabase } from "../../src/database/client.js";
import { adminAuth } from "../../src/admin/auth.js";
import { payloadTrace } from "../../src/usage/context-trace.js";
import { summarizeContext } from "../../src/admin/context-summary.js";

assert.equal(process.env.PGHOST,"127.0.0.1");
assert.equal(process.env.PGDATABASE,"contextbench");
assert(!process.env.DATABASE_URL);
const db=rawDatabase();
const {token}=await adminAuth().api.signInEmail({body:{email:"operator@example.test",password:process.env.QA_PASS}});
assert(token);
const workspace=randomUUID();
await db.query(`INSERT INTO p1_workspaces(id,user_id) SELECT $1,id FROM "user" WHERE email='user@example.test'
  ON CONFLICT (user_id) DO UPDATE SET id=excluded.id`,[workspace]);
const source=file=>execFileSync("git",["show","v0.8.4:"+file],{encoding:"utf8"});
const base=await import("data:text/javascript;base64,"+Buffer.from(source("src/usage/context-trace.js")).toString("base64"));
const original=source("src/database/migrations/context-trace.sql");
await db.query(original.slice(original.indexOf("CREATE FUNCTION"))
  .replaceAll("workbench_scope.record_context","workbench_scope.bench_record")
  .replaceAll("workbench_admin.run_context","workbench_admin.bench_read"));
const clients=[];
for(let i=0;i<4;i++){
  const writer=new pg.Client({user:"workbench_worker",password:process.env.WORKBENCH_WORKER_DB_PASSWORD});
  const reader=new pg.Client({user:"workbench_web",password:process.env.WORKBENCH_WEB_DB_PASSWORD});
  await writer.connect();await reader.connect();
  await writer.query("SELECT set_config('workbench.workspace',$1,false)",[workspace]);
  clients.push({writer,reader});
}
const pair=[{role:"user",content:"合成输入"},{role:"assistant",content:"收到"}];
const samples={
  short:{messages:pair},
  tool:{messages:[...pair,{role:"assistant",tool_calls:[{id:"c",function:{name:"kb_read"}}]},
    {role:"tool",tool_call_id:"c",content:"x".repeat(65536)}]},
  reopen:{messages:[...Array.from({length:10},()=>[{...pair[0],content:"alpha beta gamma delta ".repeat(100)},pair[1]]).flat(),pair[0]]},
};
const results=[];
async function run(version,kind,concurrency,round){
  const isBase=version==="v0.8.4", project=isBase?base.payloadTrace:payloadTrace;
  const n=120, session=randomUUID();
  await db.query("INSERT INTO p1_sessions(id,workspace_id,title) VALUES ($1,$2,'benchmark')",[session,workspace]);
  const {rows}=await db.query(`WITH runs AS (
    INSERT INTO p1_runs(id,session_id,workspace_id,status,model,locale,prompt)
    SELECT gen_random_uuid(),$1,$2,'completed','qwen','zh-CN','fixture' FROM generate_series(1,$3)
    RETURNING id)
    INSERT INTO workbench_usage.ledger(workspace_id,run_type,run_id,operation_id,cycle,metric,model,state,reserved_tokens,charged_tokens,quality,outcome)
    SELECT $2,'chat',id,gen_random_uuid(),current_date,'model','qwen','settled',100,80,'reported','completed'
    FROM runs RETURNING id,run_id`,[session,workspace,n]);
  const timings=[];
  await Promise.all(clients.slice(0,concurrency).map(async ({writer,reader},i)=>{
    for(let j=i;j<n;j+=concurrency){
      const start=performance.now();
      const t={...project(samples[kind]),stage:"sent",history:"continued",input:70,cached:0,output:10};
      if(!isBase) t.phase="dialog";
      if(kind==="reopen")Object.assign(t,{compression:"threshold",compressionState:"completed",beforeTokens:4331,afterTokens:2393,
        ...(!isBase?{compressionAt:"after",compressionMs:30}:{})});
      const p=performance.now();
      await writer.query("SELECT workbench_scope."+(isBase?"bench_record":"record_context")+"($1,$2)",[rows[j].id,t]);
      const w=performance.now();
      const data=await reader.query("SELECT item FROM workbench_admin."+(isBase?"bench_read":"run_context")+"($1,$2,'chat',$3) item",[token,workspace,rows[j].run_id]);
      const r=performance.now();
      assert.equal(data.rows[0].item.trace.messages,t.messages);
      if(!isBase)summarizeContext(data.rows.map(x=>x.item));
      if(j>=20)timings.push({projection:p-start,write:w-p,read:r-w,total:performance.now()-start});
    }
  }));
  const {rows:[{bytes}]}=await db.query("SELECT max(pg_column_size(context_trace)) bytes FROM workbench_usage.ledger WHERE id=ANY($1::uuid[])",[rows.map(x=>x.id)]);
  const metrics={};
  for(const k of Object.keys(timings[0])){
    const values=timings.map(x=>x[k]).sort((a,b)=>a-b);
    metrics[k]=[49,94].map(j=>+values[j].toFixed(4));
  }
  assert.equal(timings.length,100);
  results.push({version,kind,concurrency,round,bytes,...metrics});
}
for(let r=1;r<=3;r++)for(const c of [1,4])for(const k of Object.keys(samples))
  for(const v of r===2?["candidate","v0.8.4"]:["v0.8.4","candidate"])await run(v,k,c,r);
console.log(JSON.stringify({diagnostic:results,meter:await measureMeter(db,workspace,clients,samples)},null,2));
for(const {reader,writer} of clients){await reader.end();await writer.end();}
await db.end();
