// Single-process, single batch. No project mounts, tools, real users or production credentials.
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { createWorker, modelProfile } from "../../src/agent-runtime/pi-session.js";
import { compactTitle } from "../../src/workbench/chat/compact-title.js";
import { usageOf } from "../evaluations/relay.mjs";
import { cases, grade, markers, probe, prompts } from "./cases.mjs";

process.umask(0o077);
const live = process.argv[2] === "live";
assert(live || process.argv[2]==="mock");
if(live) assert.equal(process.env.CONTEXT_CONFIRM,"100/600000/60000");
fs.mkdirSync(".w7-runs",{recursive:true});
const previous=process.argv[3];
if(previous) assert(/^\.w7-runs\/context-[a-zA-Z0-9]{6}$/.test(previous));
const out=previous ? join(previous,"holdout") : fs.mkdtempSync(".w7-runs/context-");
if(previous) fs.mkdirSync(out);
console.log(out);
const write=(name,data)=>fs.writeFileSync(join(out,name+".json"),JSON.stringify(data,null,2)+"\n");
const limit={requests:100,input:600000,output:60000}, totals={requests:0,input:0,output:0};
const send=globalThis.fetch;
let index, phase, lastInput, stop=false;
const usage=[], results=[];
if(previous) {
  const report=JSON.parse(fs.readFileSync(join(previous,"report.json")));
  assert(report.results.length===6 && report.mode===process.argv[2] && !fs.existsSync(join(previous,"pending.json")));
  const before=JSON.parse(fs.readFileSync(join(previous,"usage.json")));
  assert.deepEqual(before.totals,report.totals);
  Object.assign(totals,before.totals);
  usage.push(...before.usage);
}
const pending=join(out,"pending.json");
globalThis.fetch=async (url,opts)=>{
  assert(!stop && !fs.existsSync(pending));
  const req=new Request(url,opts);
  assert.equal(req.url,"https://api.deepseek.com/chat/completions");
  const p=await req.json();
  assert(p.model==="deepseek-flash" && !p.tools?.length && p.stream);
  for(const m of p.messages) if(typeof m.content==="string") {
    m.content=m.content.replace(/<cwd>[\s\S]*?<\/cwd>/gu,"<cwd>/work</cwd>");
  }
  p.stream_options={include_usage:true};
  p.max_tokens=Math.min(p.max_tokens??p.max_completion_tokens??2048,phase==="summary"?2048:phase==="history"?768:1024);
  delete p.max_completion_tokens;
  const body=JSON.stringify(p);
  assert(!/\/(?:Users|private|home|var\/folders)\/|sk-[a-zA-Z0-9]{24}|\.w7-runs/u.test(body),"unexpected local data");
  lastInput=p.messages.map(m=>typeof m.content==="string"?m.content:JSON.stringify(m.content)).join("\n");
  const reserve={requests:1,input:Buffer.byteLength(body)+2048,output:p.max_tokens};
  if(Object.keys(limit).some(k=>totals[k]+reserve[k]>limit[k])) {
    stop=true;throw Error("batch budget");
  }
  fs.writeFileSync(pending,JSON.stringify({index,phase,reserve}),{flag:"wx"});
  let text;
  if(live){
    const key=fs.readFileSync("keys/deepseek-key.md","utf8").trim();
    const r=await send(req.url,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+key},body,redirect:"error",signal:AbortSignal.timeout(85000)});
    assert(r.ok,"HTTP "+r.status);
    text=await r.text();
  } else {
    const [unit,task,code,ban,old,count,format]=cases[index];
    const content=phase==="summary"?"## Goal\n"+unit+task+"\n## Constraints\n"+[unit,code,ban,count].join(" "):
      phase==="history"?"收到":JSON.stringify({单位:unit,批号:code,禁令:ban,数量:+count,格式:format});
    const n=Math.ceil(body.length/4);
    text=[{choices:[{index:0,delta:{role:"assistant",content},finish_reason:null}]},
      {choices:[{index:0,delta:{},finish_reason:"stop"}]},
      {choices:[],usage:{prompt_tokens:n,completion_tokens:30,total_tokens:n+30}}]
      .map(f=>"data: "+JSON.stringify({id:"local",model:p.model,...f})+"\n\n").join("")+"data: [DONE]\n\n";
  }
  const {input,output}=usageOf(text,true);
  totals.requests++;totals.input+=input;totals.output+=output;
  usage.push({index,phase,input,output});
  write("usage",{totals,usage});
  assert(input<=reserve.input && output<=reserve.output);
  fs.unlinkSync(pending);
  return new Response(text,{headers:{"Content-Type":"text/event-stream"}});
};
async function ask(s,q,stage) {
  phase=stage;
  const before=usage.length;
  await s.prompt(q,{expandPromptTemplates:false});
  await s.waitForIdle();
  const answer=s.messages.at(-1);
  assert(answer.role==="assistant" && answer.stopReason==="stop" && usage.length===before+1,"unconfirmed reply in "+stage);
  return answer.content.filter(c=>c.type==="text").map(c=>c.text).join("");
}
for(index=previous?6:0;index<(previous?cases.length:6);index++){
  const row=cases[index];
  const worker=await createWorker({profile:modelProfile("deepseek",{DEEPSEEK_API_KEY:"fixture"}),runDir:join(out,"session-"+index),
    systemPrompt:"你是中文业务助手，只根据用户提供的资料回答。",smokeContext:true});
  const {session,manager}=await worker.openSession();
  session.setAutoCompactionEnabled(false);
  try{
    for(const q of prompts(row))await ask(session,q,"history");
    const fork=join(out,"control-"+index+".jsonl");
    fs.copyFileSync(manager.getSessionFile(),fork);
    const {session:control}=await worker.openSession(fork);
    let baseline,original;
    try{
      control.setAutoCompactionEnabled(false);
      baseline=await ask(control,probe,"control");
      original=markers(row,lastInput);
      assert(original.every(Boolean));
    } finally { control.dispose(); }
    phase="summary";
    const t=performance.now();
    const result=await session.compact();
    const elapsed=Math.round(performance.now()-t);
    const title=compactTitle(result.summary)??null;
    const answer=await ask(session,probe,"compressed");
    const entry={id:index+1,original,summary:markers(row,result.summary),next:markers(row,lastInput),
      control:grade(row,baseline),compressed:grade(row,answer),title,
      titleMatch:!!title && row[7].test(title) && row[8].test(title),before:result.tokensBefore,after:result.estimatedTokensAfter,elapsed};
    write("review-"+index,{baseline,summary:result.summary,answer});
    results.push(entry);
    write("report",{mode:live?"live":"mock",model:"deepseek-flash",totals,results});
    console.log(entry.id,entry.title,entry.compressed.facts,totals);
  }finally{session.dispose();}
}
