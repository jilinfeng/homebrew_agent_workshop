import { agentSuite } from "./agent-suite.js";
import { memorySuite, compareCases } from "./memory-report.js";
import { knowledgeSuite, compareKnowledge } from "./knowledge-report.js";

// Missing legacy fingerprints allow inspection, but never establish a release baseline.
export function comparison(base, target) {
  const memory = target.suite === memorySuite;
  const reasons = [];
  let blocked = false;
  if (base) {
    if (base.suite !== target.suite) throw new Error("Different evaluation suites");
    for (const [field, label] of [
      ["questions", "题目"],
      ["rubric", "评分规则"],
      ...(memory
        ? []
        : [
            ["anchors", "锚点"],
            ["corpusContent", "语料"],
          ]),
    ]) {
      if (!base[field] || !target[field]) reasons.push("缺少" + label + "摘要");
      else if (base[field] !== target[field]) {
        reasons.push(label + "不同");
        blocked = true;
      }
    }
    for (const [field, label] of [
      ["mode", "环境"],
      ["model", "模型"],
      ["route", "路线"],
    ]) {
      if (base[field] !== target[field]) reasons.push(label + "不同");
    }
    if (base.mode === "mock" || target.mode === "mock") {
      reasons.push("包含模拟回执");
      blocked = base.mode !== target.mode || blocked;
    }
    if (JSON.stringify(base.cases) === JSON.stringify(target.cases)) reasons.push("逐题记录完全相同，请核对重复导入");
  }
  const rows = (memory ? compareCases : compareKnowledge)(base, target);
  if (memory && !blocked) {
    for (const entry of rows) {
      const prior = entry.before?.facts,
        current = entry.row.facts;
      if (prior && prior.source === current?.source && prior.result !== current.result) {
        if (entry.change === "same") entry.change = "changed";
        entry.factChange = current.result === "fail" ? "事实依据退步" : "事实依据改善";
      }
    }
  }
  return {
    reasons,
    rows: blocked ? rows.map((r) => ({ ...r, change: "unpaired", changed: [] })) : rows,
  };
}

export const caseKey = (row) => (row.arm ? row.id + "-" + row.arm : row.id);

// A handoff to the local operator, not a command or a remote execution token.
export function retestPlan(report, keys) {
  const items = report.cases.filter((r) => r.status !== "pending" && keys.includes(caseKey(r))).map(caseKey);
  if (!items.length || items.length !== keys.length) throw new Error("Invalid retest selection");
  const { suite, revision, batch, mode, model, route, questions, rubric, anchors, corpusContent } = report;
  if (![memorySuite, knowledgeSuite, agentSuite].includes(suite)) throw new Error("Unsupported evaluation suite");
  return {
    suite,
    revision,
    batch,
    mode,
    model,
    route,
    questions,
    rubric,
    anchors,
    corpusContent,
    items,
  };
}
