import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createUsageMeter} from "../../src/usage/runtime.js";

// Time the worker's metered model stream including independent DB commits.
// Neither the local fixture nor the benchmark sends network model requests.
export async function measureMeter(db,workspace,clients,samples) {
  const old = await import(process.env.BASELINE+"/src/usage/runtime.js");
  const model={contextWindow:128000,input:["text"],maxTokens:512};
  async function* fixed(_,payload,options) {
    await options.onPayload(payload,model);
    await options.transformHeaders({});
    yield {type:"done",message:{content:[],usage:{input:70,cacheRead:0,cacheWrite:0,output:10,totalTokens:80}}};
  }
  const measurements=[];
  for(const [kind,payload] of Object.entries(samples)) for(const concurrency of [1,4]) for(let round=1;round<=3;round++){
    // Alternate versions on adjacent batches to balance ledger growth.
    const times={candidate:[],"v0.8.4":[]};
    for(let block=0;block<6;block++) {
      for(const version of (block+round)%2?["candidate","v0.8.4"]:["v0.8.4","candidate"]){
        const baseline=version==="v0.8.4";
        const {rows}=await db.query(`WITH sessions AS (
          INSERT INTO p1_sessions(id,workspace_id,title)
          SELECT gen_random_uuid(),$1,'synthetic' FROM generate_series(1,20) RETURNING id)
          INSERT INTO p1_runs(id,session_id,workspace_id,status,model,locale,prompt)
          SELECT gen_random_uuid(),id,$1,'running','qwen','zh-CN','fixture' FROM sessions RETURNING id`,[workspace]);
        await Promise.all(clients.slice(0,concurrency).map(async ({writer},i)=>{
          const client={query:(sql,args)=>writer.query(baseline?sql.replace("workbench_scope.record_context","workbench_scope.bench_record"):sql,args)};
          for(let j=i;j<rows.length;j+=concurrency) {
            const start=performance.now();
            const meter=(baseline?old.createUsageMeter:createUsageMeter)(client,"chat",{id:rows[j].id,model:"qwen"});
            meter.describe({history:"continued"});
            for await(const event of meter.modelStream(fixed,model,payload,{}))assert.equal(event.type,"done");
            if(kind==="reopen"){
              const session={messages:payload.messages};
              meter.compaction({type:"compaction_start",reason:"threshold"},session);
              meter.compaction({type:"compaction_end",reason:"threshold",result:{summary:"fixture",tokensBefore:4331,estimatedTokensAfter:2393}},session);
            }
            await meter.flushCompression();
            if(block) times[version].push(performance.now()-start);
          }
        }));
        const ids=rows.map(r=>r.id);
        const ok=await db.query(`SELECT 1 FROM workbench_usage.ledger WHERE run_id=ANY($1::uuid[])
          AND state='settled' AND charged_tokens=80 AND context_trace->>'stage'='sent'
          AND ($2::boolean OR context_trace->>'compressionState'='completed')`,[ids,kind!=="reopen"]);
        assert.equal(ok.rowCount,20);
        await db.query("UPDATE p1_runs SET status='completed' WHERE id=ANY($1::uuid[])",[ids]);
      }
    }
    for(const [version,values] of Object.entries(times)){
      assert.equal(values.length,100);
      values.sort((a,b)=>a-b);
      measurements.push({kind,concurrency,round,version,p50:+values[49].toFixed(3),p95:+values[94].toFixed(3)});
    }
  }
  return measurements;
}
