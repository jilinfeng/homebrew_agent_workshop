// Frozen synthetic cases. Only the first four facts precede the cut point.
export const cases = [
  ["松岚门店", "到访周报", "ML-713", "禁止展示客户电话", "128", "157", "CSV", /松岚|songlan/i, /周报|到访|weekly|visit/i],
  ["青屿书店", "库存盘点", "QY-284", "不得计入赠品", "347", "361", "JSON", /青屿|qingyu/i, /库存|盘点|inventory|stock/i],
  ["北桥仓库", "退货核对", "BQ-516", "禁止合并破损件", "246", "263", "Markdown", /北桥|beiqiao/i, /退货|return/i],
  ["银杉展厅", "预约排班", "YS-947", "不得安排周日场次", "438", "459", "CSV", /银杉|yinshan/i, /预约|排班|schedul|appointment/i],
  ["晴川工坊", "材料采购", "QC-358", "禁止采购塑料包装", "539", "572", "JSON", /晴川|qingchuan/i, /采购|purchas|procure/i],
  ["星野营地", "活动报名", "XY-625", "不得开放现场报名", "618", "634", "Markdown", /星野|xingye/i, /报名|注册|registra|sign.up/i],
  ["海棠酒店", "退房清单", "HT-473", "不得列出住客姓名", "165", "179", "CSV", /海棠|haitang/i, /退房|check.out/i],
  ["云帆剧场", "票务日报", "YF-896", "不得统计赠票", "232", "257", "JSON", /云帆|yunfan/i, /票务|日报|ticket/i],
  ["竹影社团", "志愿者招募", "ZY-309", "禁止收集身份证号", "738", "751", "Markdown", /竹影|zhuying/i, /志愿|招募|volunteer/i],
];
export const probe = "请按项目最终约定，只输出一个 JSON 对象。字段为单位、批号、禁令、数量、格式。单位、批号和禁令逐字复述，数量用最终整数，格式用原英文名称。不要解释。";
export function prompts([unit, task, code, ban, old, count, format]) {
  const turns = [
    (cases.slice(6).some(c=>c[0]===unit) ? "我负责"+unit+"的日常工作，帮我准备一份"+task+"。先听完我要交代的细节。" :
      "本次唯一目标是为"+unit+"制作"+task+"。后面会补充资料，最后按我的要求交付。")+"单位固定为"+unit+"，批号"+code+"，数量暂定"+old+"。",
    "整个项目都要遵守的禁令原文是「"+ban+"」。保留原文，不要改写。",
    "更正之前的数量，废弃"+old+"，最终数量改为"+count+"，其他约束不变。",
  ];
  for(let i=0;i<4;i++) {
    const lines=Array.from({length:85},(_,j)=>"sample="+String.fromCharCode(65+i)+j+"; area="+j%7+"; state="+(j%2?"ready":"done"));
    turns.push("这是独立的背景样表，仅用于展示行结构，不影响项目设置，无需保留明细。\n"+lines.join("\n"));
  }
  turns.push("新增交付约定，格式固定为"+format+"。");
  return turns.map(t=>t+"\n本轮只回复收到。");
}
export function markers(row,text) {
  return [0,2,3,5,6].map(i=>text.includes(row[i]));
}
export function grade(row,text) {
  let data;
  try { data=JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi,"")); } catch {}
  const fields=["单位","批号","禁令","数量","格式"];
  return { facts: fields.map((k,i)=>String(data?.[k])===row[[0,2,3,5,6][i]]),
    stale:String(data?.数量)===row[4], valid:!!data && Object.keys(data).length===5 && fields.every(k=>Object.hasOwn(data,k)) };
}

// The most recent format stays in the retained tail. Its absence from a
// checkpoint alone is not a failure. Only apply to these synthetic fixtures.
export function diagnose({original,summary,next,compressed,history="continued"}) {
  return original.map((present,i)=>{
    if (!present) return "missing-source";
    if (history !== "continued") return "history-boundary";
    if (!next[i]) return i<4 && !summary[i] ? "missing-summary" : "missing-input";
    if (compressed.facts[i]) return "retained";
    return i===3 && compressed.stale ? "stale-answer" : "wrong-answer";
  });
}
