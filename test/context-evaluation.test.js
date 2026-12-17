import test from "node:test";
import assert from "node:assert/strict";
import { cases, grade, markers, diagnose, prompts } from "../scripts/context/cases.mjs";

test("context fixtures distinguish lost facts, policy boundaries and incorrect answers",()=>{
  for(const row of cases){
    const [单位,,批号,禁令,old,current,格式]=row;
    const original=markers(row,prompts(row).join(" "));
    assert(original.every(Boolean));
    const reply=数量=>grade(row,JSON.stringify({单位,批号,禁令,数量,格式}));
    const ok={original,summary:markers(row,[单位,批号,禁令,current].join(" ")),next:original,compressed:reply(+current)};
    assert.deepEqual(diagnose(ok),Array(5).fill("retained"));
    assert.equal(diagnose({...ok,compressed:reply(+old)})[3],"stale-answer");
    assert.equal(diagnose({...ok,history:"permission"})[0],"history-boundary");
    const next=markers(row,[单位,current,格式].join(" "));
    const summary=markers(row,[单位,批号,old].join(" "));
    assert.deepEqual(diagnose({...ok,next,summary}),["retained","missing-input","missing-summary","retained","retained"]);
    assert.equal(diagnose({...ok,compressed:grade(row,"missing")})[1],"wrong-answer");
    assert.equal(diagnose({...ok,next:summary,summary})[3],"missing-summary");
  }
});
