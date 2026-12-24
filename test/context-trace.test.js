import test from "node:test";
import assert from "node:assert/strict";
import { failureReason, knowledgeTrace, memoryTrace, payloadTrace } from "../src/usage/context-trace.js";
import { createUsageMeter } from "../src/usage/runtime.js";

function failingSettlement({ recoveryOffline = false } = {}) {
  const writes = [];
  const attempts = [];
  const recovered = [];
  const meter = createUsageMeter({ async query(sql, params) {
    if (sql.includes("reserve_usage")) return { rows: [{ reservation: { id: "ticket", maxTokens: 10 } }] };
    if (sql.includes("start_usage")) return { rows: [{ started: true }] };
    if (sql.includes("settle_")) {
      attempts.push(params);
      throw new Error("settlement interrupted");
    }
    if (sql.includes("recover_usage_ticket")) {
      recovered.push(params);
      if (recoveryOffline) throw new Error("database unavailable");
    }
    if (sql.includes("record_context")) writes.push(params[1]);
  } }, "chat", { id: "run" });
  return { meter, writes, attempts, recovered };
}

test("failed settlement retains the original tool exception, records diagnostics and blocks more usage", async () => {
  const { meter, writes, attempts, recovered } = failingSettlement();
  const original = new Error("original timeout");
  await assert.rejects(meter.tool("read", "op", async () => { throw original; }), error => error === original);
  assert.equal(attempts.length, 1);
  assert.deepEqual(recovered, [["ticket", "chat", "run", null, null, null, null, null, null]]);
  assert.deepEqual(writes.map(w => w.failure), ["timeout"]);
  assert.throws(() => meter.check(), /usageUnavailable/);
  await assert.rejects(meter.tool("read", "next", () => assert.fail()), /usageUnavailable/);
  const success = failingSettlement();
  await assert.rejects(success.meter.tool("read", "op", async () => 42), /usageUnavailable/);
  assert.deepEqual(success.writes.map(w => w.failure), ["failed"]);
  const offline = failingSettlement({ recoveryOffline: true });
  await assert.rejects(offline.meter.tool("read", "op", async () => { throw original; }), error => error === original);
  assert.deepEqual(offline.writes.map(w => w.failure), ["timeout"]);
  assert.throws(() => offline.meter.check(), /usageUnavailable/);
});

test("model settlement is attempted once, including terminal error events, thrown errors and cancellation", async () => {
  for (const type of ["throw", "abort", "error", "done"]) {
    const { meter, writes, attempts, recovered } = failingSettlement();
    const controller = new AbortController();
    const source = async function* (_, context, options) {
      await options.transformHeaders({});
      if (type === "abort") controller.abort();
      if (type === "abort" || type === "throw") throw new Error("original timeout");
      if (type === "error") yield { type, error: { stopReason: "error", errorMessage: "original timeout" } };
      if (type === "done") yield { type, message: { content: [], usage: { totalTokens: 4, input: 3, output: 1 } } };
    };
    const prepare = (context, model, observe) => { observe("memo", "tip"); return context; };
    const stream = meter.modelStream(source, { input: ["text"], maxTokens: 10 }, { messages: [] },
      { signal: controller.signal }, undefined, prepare);
    const events = await Array.fromAsync(stream);
    assert.equal(events.length, 1);
    assert.equal(events[0].error.errorMessage, type === "done" ? "usageUnavailable" : "original timeout");
    assert.equal(events[0].error.stopReason, type === "abort" ? "aborted" : "error");
    assert.equal(attempts.length, 1);
    assert.deepEqual(recovered, [["ticket", "chat", "run", ...attempts[0].slice(4)]]);
    assert.equal(recovered[0][3], 4);
    assert.equal(attempts[0][1], type === "done" ? 4 : null);
    assert.deepEqual(writes.map(w => w.failure), [type === "abort" ? "aborted" : type === "done" ? "failed" : "timeout"]);
    assert.throws(() => meter.check(), /usageUnavailable/);
  }
});

test("wire roles are disjoint and images and secrets stay out of snapshots", () => {
  const trace = payloadTrace({ messages: [
    {role:"developer", content:"abcd私密规则"},
    {role:"user", content:"旧"}, {role:"assistant", content:"答"},
    {role:"user", content:[{type:"text",text:"abcd"},{type:"image_url",image_url:{url:"secret"}}]},
    {role:"assistant", tool_calls:[{arguments:"secret"}]}, {role:"tool",content:"结果"},
  ], tools:[{name:"secret"}]}, "私密", "规则");
  assert.deepEqual(trace, { outline:"SUAUAT", messages:6, tools:1, images:1, historyMessages:2, historyTokens:2, systemTokens:1,
    userTokens:1, memoryTokens:4, definitionTokens:5, assistantTokens:6, resultTokens:2, kbResultTokens:0, memoryResultTokens:0 });
  assert.equal(failureReason({message:"HTTP 429 secret"}), "rate");
  assert.equal(failureReason({message:"timed out"}), "timeout");
  assert.equal(failureReason({}, {aborted:true}), "aborted");
  assert.deepEqual(knowledgeTrace({choices:["secret"],evidence:{K1:"secret"},trace:[{name:"kb_read",overBudget:2,stale:1}]}),
    {candidates:1,evidence:1,evidenceBytes:0,expansions:1,overBudget:2,stale:1,libraries:0});
});

test("memory reasons distinguish filtering, relevance, caps and input headroom", () => {
  const items = Array.from({length:40}, (_,i) => ({id:String(i).padStart(8,"0")+"-secret"}));
  const notes = memoryTrace(items,items.slice(0,4),items.slice(0,3),items.slice(0,2),items.slice(0,1),false);
  assert.equal(notes.length,20);
  assert.deepEqual(notes.slice(0,5).map(n=>n[1]),["included","budget","limit","irrelevant","filtered"]);
  assert.equal(memoryTrace(items,[],[],[],[],true)[0][1],"override");
  assert.doesNotMatch(JSON.stringify(notes),/secret/);

  const detailed = memoryTrace(items.slice(0, 7), items.slice(0, 6), items.slice(0, 3), items.slice(0, 1), items.slice(0, 1), false, {
    budgetSkipped: new Set([items[1].id]),
    limitSkipped: new Set([items[2].id]),
    ambiguous: new Set([items[3].id]),
    omitted: new Set([items[4].id]),
    impersonal: true,
  });
  assert.deepEqual(detailed.map((n) => n[1]), ["included", "budget", "limit", "ambiguous", "omitted", "impersonal", "filtered"]);
  assert.equal(memoryTrace(items.slice(0, 1), [], [], [], [], false, { permission: true })[0][1], "permission");
  assert.doesNotMatch(JSON.stringify(detailed), /secret/);
});

test("diagnostics follow final payload, preserve settlement, and flush trailing compaction once", async () => {
  const data = [];
  let settled = 0;
  const client = { async query(sql, params) {
    if (sql.includes("reserve_usage")) return {rows:[{reservation:{id:"ticket",maxTokens:10}}]};
    if (sql.includes("start_usage")) return {rows:[{started:true}]};
    if (sql.includes("settle_usage")) settled++;
    if (sql.includes("record_context")) data.push(params[1]);
  }};
  const meter = createUsageMeter(client,"chat",{id:"run"});
  const model = {input:["text"],maxTokens:10,contextWindow:1000};
  const source = async function* (_,context,options) {
    await options.onPayload(context,model);
    await options.transformHeaders({});
    yield {type:"done",message:{content:[],usage:{totalTokens:5,input:1,cacheRead:3,output:1}}};
  };
  const stream = meter.modelStream(source, model, {messages:[]}, {
    onPayload: () => ({messages:[{role:"user",content:"abcd"}]}),
  });
  for await (const event of stream) assert.equal(event.type,"done");
  meter.compaction({type:"compaction_start",reason:"threshold"},{messages:[{role:"user"},{role:"toolResult"},{role:"assistant"}]});
  meter.compaction({type:"compaction_end",reason:"threshold",result:{tokensBefore:400,estimatedTokensAfter:120,summary:"私密"}},{messages:[{role:"assistant"}]});
  await meter.flushCompression();
  await meter.flushCompression();
  assert.equal(settled,1);
  assert.equal(data.length,2);
  assert.equal(data[0].userTokens,1);
  assert.equal(data[0].cached,3);
  assert.equal(data[0].phase,"dialog");
  const {compressionMs, ...terminal} = data[1];
  assert.ok(compressionMs >= 0);
  assert.deepEqual(terminal,{compressionAt:"after",compression:"threshold",compressionState:"completed",beforeTokens:400,summaryBytes:6,discardedMessages:2,afterTokens:120,reducedUsers:1,reducedTools:1,reducedAnswers:0});
  const original = client.query;
  client.query = (sql, params) => {
    if (sql.includes("record_context")) throw new Error("offline");
    return original(sql,params);
  };
  assert.equal(await meter.tool("kb_read","op",async () => 42),42);
  assert.equal(settled,2);
  meter.check();
});

import { compactTitle } from "../src/workbench/chat/compact-title.js";
import { summarizeContext } from "../src/admin/context-summary.js";

test("sidebar titles only extract a bounded, plain goal line", () => {
  assert.equal(compactTitle("## Goal\n- 用户希望核对两周报表。补充说明\n## Progress\nprivate"), "核对两周报表");
  assert.equal(compactTitle("## Goal\n为书店制作盘点表/交付物。后续会补充资料"),"为书店制作盘点表");
  assert.equal(compactTitle("## Goal\n核对退货（退货 reconciliation），后续补充资料"),"核对退货");
  assert.equal(compactTitle("## Goal\n打开 /项目/交付物"),undefined);
  assert.equal(compactTitle("## 目标\r\n\r\n**整理项目周报**"), "整理项目周报");
  assert.equal(Array.from(compactTitle("## Goal\n" + "📦发货".repeat(15))).length,34);
  for (const bad of [null,"正文","## Goal\n## Progress\nsecret","## Goal\n- https://domain.test",
    "## Goal\n密码 1234", "## Goal\n联系 a@example.test", "## Goal\nread\u202efile", "## Goal\n(none)"]) {
    assert.equal(compactTitle(bad),undefined);
  }
});

test("ordinary diffs, peaks and summary grouping stay separate from ledger totals", () => {
  const row = (phase,input,more={}) => ({metric:"model",quality:"reported",model:"qwen",state:"settled",
    charged:15,trace:{phase,stage:"sent",history:"continued",messages:8,input,cached:2,resultTokens:30,...more}});
  const result = summarizeContext([row("dialog",10),{metric:"tool",charged:20},row("dialog",20,{messages:10}),
    row("summary",100),{...row("summary",90,{compressionAt:"after",compressionState:"completed"}),
      next:{id:"next",history:"continued",messages:7,quality:"reported",model:"qwen",input:11,cached:4}}]);
  const { stats, entries } = result;
  assert.equal(stats.peak.value,22);
  assert.equal(stats.tools.anchor,entries[0].anchor);
  assert.equal(stats.charged,60);
  assert.equal(stats.summaryTokens,30);
  assert.equal(stats.completed,1);
  assert.equal(entries[2].diff.input,10);
  assert.equal(entries[4].groupSize,2);
  assert.deepEqual(entries[4].nextDiff,{from:2,messages:-3,input:-7,parts:[]});
  const end = entries[4];
  for (const field of [{history:"knowledge"},{history:"permission"},{history:"resumed"},{model:"glm"}]) {
    const {entries:pair} = summarizeContext([row("dialog",10),{...end,next:{...end.next,...field}}]);
    assert.equal(pair[1].nextDiff,null);
  }
  const missing = summarizeContext([row("dialog",10), row("dialog",null),
    {metric:"model",state:"started"},row("dialog",20),row("dialog",30,{history:"resumed"})]);
  assert.equal(missing.stats.pending,1);
  assert.equal(missing.entries[1].diff.input,null);
  assert.equal(missing.entries[3].diff,undefined);
  assert.equal(missing.entries[4].diff,null);
  assert.equal(summarizeContext([{metric:"tool"}]).stats.requests,0);
});

test("first, aborted, failed and interrupted compactions never double-write a boundary", async () => {
  for (const end of ["completed","aborted","failed","started"]) {
    const writes = [];
    const meter=createUsageMeter({async query(sql,p) {
      if (sql.includes("reserve_usage")) return {rows:[{reservation:{id:"t",maxTokens:20}}]};
      if (sql.includes("start_usage")) return {rows:[{started:true}]};
      if (sql.includes("record_context")) writes.push(JSON.parse(JSON.stringify(p[1])));
    }},"chat",{id:"fake"});
    const session={messages:[]};
    const start=()=>meter.compaction({type:"compaction_start",reason:"threshold"},session);
    if (end==="completed") {
      start();
      meter.compaction({type:"compaction_end",reason:"threshold",result:{summary:"sensitive"}},session);
    }
    const source=async function* (_,ctx,options) {
      await options.transformHeaders({});
      yield {type:"done",message:{content:[],usage:{totalTokens:1,input:1,output:0}}};
    };
    for await (const event of meter.modelStream(source,{input:["text"],maxTokens:20},{messages:[]},{})) assert.equal(event.type,"done");
    if (end!=="completed") {
      start();
      if (end!=="started") meter.compaction({type:"compaction_end",reason:"threshold",aborted:end==="aborted"},session);
    }
    if (end === "aborted") {
      start();
      meter.compaction({type:"compaction_end",reason:"threshold",aborted:false},session);
    }
    await meter.flushCompression();
    await meter.flushCompression();
    if (end === "aborted") assert.equal(writes.at(-1).compressionIncomplete,true);
    assert.equal(writes.at(-1).compressionState,end);
    assert.equal(writes.at(-1).compressionAt,end==="completed"?"before":"after");
    assert.equal(writes.filter(x=>x.compressionState).length,1);
    assert.doesNotMatch(JSON.stringify(writes),/sensitive/);
  }
});

test("tool subcategories attribute only matching current calls; unknown IDs stay in the remainder",()=>{
  const call=(id,name)=>({id,function:{name,arguments:"private"}});
  const result=(id,content)=>({role:"tool",tool_call_id:id,content});
  const payload={messages:[
    {role:"assistant",tool_calls:[call("old","kb_read")]},result("old","before"),
    {role:"user",content:"question"},
    {role:"assistant",tool_calls:[call("a","kb_read"),call("b","memory_search"),call("c","memory_read"),
      call("d","kb_search"),call("e","memory_edit"),call("ambiguous","kb_read"),call("ambiguous","memory_read")]},
    result("b","abcd"),result("a","中文"),result("c",[{type:"text",text:"12345678"}]),
    result("d","1234"),result("e","1234"),result("old","abcd"),result("ambiguous","xy"),result("missing","abcd")
  ]};
  const t=payloadTrace(payload);
  assert.deepEqual([t.kbResultTokens,t.memoryResultTokens,t.resultTokens],[3,4,10]);
  assert.doesNotMatch(JSON.stringify(t),/ambiguous|private|中文/);
  assert.equal(payloadTrace(payload).memoryResultTokens,4);
});

test("repeat hints only mark successful identical executions in one meter before a write",async()=>{
  const records=[];
  const client={async query(q,p){
    if(q.includes("reserve_usage"))return {rows:[{reservation:{id:"local"}}]};
    if(q.includes("start_usage"))return {rows:[{started:true}]};
    if(q.includes("record_context"))records.push(p[1]);
  }};
  const meter=()=>createUsageMeter(client,"chat",{id:"local"});
  const current=meter();
  async function run(name,value,failed=false,m=current){
    const t=m.wrapTool({name,execute:async()=>({isError:failed})},()=>({getBranch:()=>[]}));
    await t.execute(String(records.length),{code:value});
    return records.at(-1).repeatRead;
  }
  for(const name of ["kb_read","memory_read"]){
    assert.equal(await run(name,"private",true),undefined);
    assert.equal(await run(name,"private"),undefined);
    assert.equal(await run(name,"private"),1);
    assert.equal(await run(name,"private",true),undefined);
    assert.equal(await run(name,"private",false,meter()),undefined);
    await run("memory_edit","other");
    assert.equal(await run(name,"private"),undefined);
    for(let i=0;i<2;i++)assert.equal(await run(name,"x".repeat(2049)),undefined);
  }
  assert.doesNotMatch(JSON.stringify(records),/private|other|[a-f0-9]{64}/);
  const dialog={metric:"model",model:"glm",trace:{phase:"dialog",stage:"sent",messages:3,history:"fresh",resultTokens:2}};
  const read={metric:"tool",tool:"kb_read",outcome:"completed",trace:{repeatRead:1}};
  const {stats,entries}=summarizeContext([dialog,read,dialog,dialog]);
  assert.equal(stats.repeats,1);
  assert.equal(entries[2].diff.reads,1);
  assert.equal(entries[3].diff.reads,0);
});
