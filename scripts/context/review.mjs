// Offline report. Do not copy prompts, model replies or summaries into docs.
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { compactTitle } from "../../src/workbench/chat/compact-title.js";
import { cases, grade, diagnose, markers } from "./cases.mjs";

const folder=process.argv[2];
const read=(dir,file)=>JSON.parse(fs.readFileSync(join(dir,file+".json"),"utf8"));
const rows=[];
let mode;
for(const part of ["","holdout"]){
  const dir=join(folder,part);
  assert(!fs.existsSync(join(dir,"pending.json")));
  const report=read(dir,"report");
  mode??=report.mode;
  assert.equal(report.mode,mode);
  assert.equal(report.results.length,part?3:6);
  for(const r of report.results){
    const i=rows.length, c=cases[i];
    assert.equal(r.id,i+1);
    const review=read(dir,"review-"+i);
    assert.deepEqual(grade(c,review.answer),r.compressed);
    assert.deepEqual(grade(c,review.baseline),r.control);
    assert.deepEqual(markers(c,review.summary),r.summary);
    const replay=compactTitle(review.summary)??null;
    const matches=t=>!!t && c[7].test(t) && c[8].test(t);
    assert.equal(matches(r.title),r.titleMatch);
    rows.push({...r,diagnosis:diagnose(r),replay,replayMatch:matches(replay)});
  }
}
const {totals,usage}=read(join(folder,"holdout"),"usage");
assert.deepEqual(totals,read(join(folder,"holdout"),"report").totals);
const phases={};
for(const u of usage) {
  const p=phases[u.phase]??={requests:0,input:0,output:0};
  p.requests++;p.input+=u.input;p.output+=u.output;
}
for(const k in totals) assert.equal(totals[k],Object.values(phases).reduce((n,p)=>n+p[k],0));
console.log(JSON.stringify({mode,model:"deepseek-flash",totals,phases,rows},null,2));
