import test from "node:test";
import assert from "node:assert/strict";
import { failureReason, knowledgeTrace, memoryTrace, payloadTrace } from "../src/usage/context-trace.js";
import { createUsageMeter } from "../src/usage/runtime.js";

test("wire roles are disjoint and images and secrets stay out of snapshots", () => {
  const trace = payloadTrace({ messages: [
    {role:"developer", content:"abcd私密规则"},
    {role:"user", content:"旧"}, {role:"assistant", content:"答"},
    {role:"user", content:[{type:"text",text:"abcd"},{type:"image_url",image_url:{url:"secret"}}]},
    {role:"assistant", tool_calls:[{arguments:"secret"}]}, {role:"tool",content:"结果"},
  ], tools:[{name:"secret"}]}, "私密", "规则");
  assert.deepEqual(trace, { outline:"SUAUAT", messages:6, tools:1, images:1, historyMessages:2, historyTokens:2, systemTokens:1,
    userTokens:1, memoryTokens:4, definitionTokens:5, assistantTokens:6, resultTokens:2 });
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
  assert.deepEqual(data[1],{compression:"threshold",compressionState:"completed",beforeTokens:400,summaryBytes:6,discardedMessages:2,afterTokens:120,reducedUsers:1,reducedTools:1,reducedAnswers:0});
  const original = client.query;
  client.query = (sql, params) => {
    if (sql.includes("record_context")) throw new Error("offline");
    return original(sql,params);
  };
  assert.equal(await meter.tool("kb_read","op",async () => 42),42);
  assert.equal(settled,2);
  meter.check();
});
