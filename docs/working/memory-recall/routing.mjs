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
const selected = (items,q,options) => memorySelection(items,q,undefined,options).values.map(n=>n.title);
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
// Multi-turn follow-up evaluation matrix across the 5 P2 recall gap cases.
const topics = [
  [35,"按项目约定整理发票打印方式","```json\n{\"invoice\":\"INV-1\"}\n```"],
  [66,"按项目约定检查构建流程","const a = 1;\nconst b = 2;\nreturn a + b;\nexport default a;"],
  [89,"我想回顾自己的入睡习惯","22:00\n22:30\n23:00\n23:30"],
  [93,"按项目约定调整页脚","```txt\nPage 1 / 10\nPage 2 / 10\n```"],
  [98,"检查本项目常量名的代码风格","const foo = 1;\nconst bar = 2;\nreturn foo;\nexport { bar };"],
];
for(const [id,previous,codeTurn] of topics){
  const s=samples[id-1],items=s.notes.map((n,i)=>make(n,i,s.project));
  const q=s.query, expected=s.notes[s.target].title;
  const direct=memorySelection(items,q,undefined,{historyPrompts:[previous]});
  const afterCode=memorySelection(items,q,undefined,{historyPrompts:[previous,codeTurn]});
  const wrong=memorySelection(items,q,undefined,{historyPrompts:["请帮我挑文具"]});
  const shifted=memorySelection(items,q,undefined,{historyPrompts:[previous,"换个话题，聊聊天气"]});
  const excluded=memorySelection(items,`${q}，不要提${expected}`,undefined,{historyPrompts:[previous]});
  console.log({
    id, q, expected,
    standalone: selected(items,q),
    direct: direct.values.map(n=>n.title),
    afterCode: afterCode.values.map(n=>n.title),
    wrongTopic: wrong.values.map(n=>n.title),
    afterShift: shifted.values.map(n=>n.title),
    excluded: excluded.values.map(n=>n.title),
  });
}
// Ambiguity check: P2 #93 contains competing header/footer rules with no disambiguating history.
const s93 = samples[92];
const ambiguousItems = s93.notes.map((n, i) => make(n, i, s93.project));
const amb = memorySelection(ambiguousItems, "页码排在哪里", undefined, { historyPrompts: ["整理文档"] });
console.log({ case: "page-number-ambiguity", status: amb.followup.status, selected: amb.values.map(n => n.title) });
