// Run from the project root with Node 22. No server, model, or database.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
globalThis.fetch = () => { throw Error("Offline only"); };
const moduleAt = file => import(pathToFileURL(resolve(file)));
const {samples} = await moduleAt("scripts/p2/samples.mjs");
const {memorySelection} = await moduleAt("src/capabilities/memory-runtime.js");
const {searchMemories,searchPlan} = await moduleAt("src/capabilities/memory.js");
const {impersonalQuestion} = await moduleAt("src/capabilities/memory-relevance.js");
const {first} = await moduleAt("scripts/p5-memory/cases.mjs");
const {second} = await moduleAt("scripts/p5-memory/cases-b.mjs");
const {third} = await moduleAt("scripts/p5-memory/cases-c.mjs");
const make = (n,i,projectId) => ({...n,id:String(i),summary:n.content,revision:1,projectId,kind:projectId?"decision":"preference"});
const selected = (items,q) => memorySelection(items,q).values.map(n=>n.title);
const pool = (items,q) => searchMemories(items,q).map(n=>n.title);
const modes = ["current","allSearchHits","onlyUnique","uniqueWithFilters"];
const result = modes.map(mode=>({mode,total:0,exact:0,negative:0,unrelated:0}));
for(const {notes,probes} of [first,second,third]){
  const items=notes.map((n,i)=>make(n,i,n.personal?null:"project"));
  for(const {query:q,expected} of probes){
    const base=selected(items,q), raw=pool(items,q), plan=searchPlan(items,q);
    const allowed=searchMemories(items,q).filter(n=>!impersonalQuestion(q)&&plan.permitsLookup(n,{query:q})).map(n=>n.title);
    const unique=list=>list.length===1?list:[];
    for(const [i,fallback] of [[],raw,unique(raw),unique(allowed)].entries()){
      const r=result[i], hits=base.length?base:fallback;
      r.total++;
      if(hits.length===expected.length&&expected.every(t=>hits.includes(t)))r.exact++;
      if(!expected.length){r.negative++;if(hits.length)r.unrelated++;}
    }
  }
}
console.table(result);
// Analyst-created variants with topic cues, not historical user turns.
const topics = [[35,"按项目约定整理发票打印方式"],[66,"按项目约定检查构建流程"],[89,"我想回顾自己的入睡习惯"],[93,"按项目约定调整页脚"],[98,"检查本项目常量名的代码风格"]];
for(const [id,previous] of topics){
  const s=samples[id-1],items=s.notes.map((n,i)=>make(n,i,s.project));
  const q=s.query;
  console.log({id,q,expected:s.notes[s.target].title,base:selected(items,q),search:pool(items,q),
    withIntent:selected(items,"按之前的约定，"+q),previous,withTopic:selected(items,previous+" "+q),
    wrongTopic:selected(items,"请帮我挑文具 "+q)});
}
