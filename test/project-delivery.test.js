import assert from "node:assert/strict";
import test from "node:test";
import { workbenchPrompt } from "../src/workbench/chat/prompt.js";

test("project delivery experiment only extends sandbox project instructions when enabled", t => {
  const old = process.env.AGENT_PROJECT_DELIVERY;
  t.after(() => {
    if (old === undefined) delete process.env.AGENT_PROJECT_DELIVERY;
    else process.env.AGENT_PROJECT_DELIVERY = old;
  });
  delete process.env.AGENT_PROJECT_DELIVERY;
  for (const locale of ["zh-CN", "en"]) {
    const base = workbenchPrompt(locale, true);
    const chat = workbenchPrompt(locale, false);
    assert.equal(workbenchPrompt(locale, true, "project-a"), base);
    process.env.AGENT_PROJECT_DELIVERY = "1";
    assert.equal(workbenchPrompt(locale, false, "project-a"), chat);
    assert.equal(workbenchPrompt(locale, true), base);
    const prompt = workbenchPrompt(locale, true, "project-a");
    assert.equal(prompt, workbenchPrompt(locale, true, "project-b"));
    assert.ok(prompt.startsWith(base + "\n\n"));
    const extra = prompt.slice(base.length);
    assert.ok(extra.includes("read(check=true)") && extra.includes("bash"));
    assert.match(extra, locale === "en" ? /normal case.*boundary case.*Fix failures.*rerun.*Finish.*gaps/ :
      /正常案例.*边界案例.*修复.*复验.*交付.*未验证项/);
    assert.doesNotMatch(extra, /project-a|project-b|plan_b1|move\.txt/);
    delete process.env.AGENT_PROJECT_DELIVERY;
  }
});
