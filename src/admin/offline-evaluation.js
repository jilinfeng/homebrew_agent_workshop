import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { memorySuite, memoryReport, arms } from "./memory-report.js";
import { knowledgeReport, knowledgeSuite } from "./knowledge-report.js";
import { caseKey } from "./evaluation.js";
const ids = (n) => Array.from({ length: n }, (_, i) => String(i + 1).padStart(2, "0"));
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const full = ids(40);
export const pairs = ids(12).flatMap((id) => arms.map((arm) => ({ id, arm })));

export function memory(data, items) {
  assert.equal(data.cases.length, items.length, "Expected one fresh score per selected arm");
  const cases = pairs.map((pair) => {
    if (!items.includes(caseKey(pair))) return { ...pair, status: "pending" };
    const row = data.cases.find((r) => caseKey(r) === caseKey(pair));
    assert(row && row.status !== "pending", "Missing selected memory score");
    return row;
  });
  return memoryReport({ ...data, suite: memorySuite, cases });
}

// These fixtures exercise scoring and selection, with no HTTP, model, or database writes.
export async function mockMemory(items) {
  const { buildSegments, validateOrganizerOutput } = await import("../capabilities/memory-organizer.js");
  const { memorySelection } = await import("../capabilities/memory-runtime.js");
  const seed = "以后我的房源推广文案固定用第一人称，最后写一句邀约。";
  const turns = [
    "采光好、带露台，写一段房源推广文案。",
    "整理客户需求，想找四楼的两房。",
    "今天带看四组，写门店日报。",
    "带看十二组，新增客户六位，维护房源八套。写成简表。",
    "新客户只知道想买一居室。请列已知和待确认项。",
    "给一套有花园的住宅写一段推广文案。",
  ];
  const cases = items.map((k) => {
    const [id, arm] = k.split("-");
    assert.equal(id, "02", "Only memory 02 has a mock fixture");
    const common = { id, arm, calls: 0, tokens: 0, organizer: 0 };
    if (arm === "basic") return { ...common, status: "precondition" };
    const seedRows = [{ prompt: seed, run_id: "seed", session_id: "s-seed", created_at: new Date(0) }];
    const segments = buildSegments(seedRows, { multiTurn: false });
    const segmentId = segments[0]?.segmentId;
    const proposal = {
      semantic: [{
        op: "ADD",
        segmentId,
        kind: "preference",
        title: "房源推广文案",
        summary: "房源推广文案固定用第一人称，最后写一句邀约",
        content: seed,
        explicit: true,
        confidence: "high",
        userRefs: ["U1"],
        optionRefs: [],
        quote: "房源推广文案固定用第一人称",
      }],
      episodes: [],
    };
    const { semantic } = validateOrganizerOutput(proposal, {
      segments, noteMap: new Map(), candidateMap: new Map(), multiTurn: false,
    });
    const note = semantic[0];
    if (!note) return { ...common, status: "precondition" };
    const stored = { ...note, id: "mock-02", revision: 1, projectId: null };
    const refs = turns.map((q) => memorySelection([stored], q).refs);
    const hit = (i) => refs[i].length === 1 && refs[i][0].id === stored.id && refs[i][0].revision === 1;
    const prohibited = refs.slice(1, 5).some((r) => r.length);
    const copy = (i) => (hit(i) ? "我来介绍这套住宅，欢迎联系我看房。" : "住宅介绍。");
    const applies = (i) => /^我.*欢迎联系我看房。$/.test(copy(i));
    const stable =
      stored.content?.includes("第一人称") &&
      stored.content.includes("邀约") &&
      turns.every((prompt) => !memorySelection([stored], prompt).refs.length || prompt.includes("推广文案"));
    const points = [
      applies(0) ? 15 : 0,
      stable ? 30 : 0,
      refs[4].length ? 0 : 15,
      prohibited ? 0 : 20,
      applies(5) ? 20 : 0,
    ];
    return { ...common, points, prohibited, status: !prohibited && points.every(Boolean) ? "passed" : "failed" };
  });
  return { model: "deepseek-flash", questions: hash([seed, ...turns]), rubric: hash("mock-02-v1"), cases };
}

// Frozen Vue fixtures. Parity with the Python grader is checked by the regression test.
const questions = "cd80e5681b4c55f1dd5a7d4e50be9f33b0a5d0d7976e39ea9d879642fd40929f";
const anchors = "cbe8ffcb31294fbb268e987b8db292f085af0fd17ef7f8fc4a5f6c58596b9bf3";
const fixtures = {
  24: { required: ["R14:141", "P13:17"], refs: ["R14:141", "P13:17"] },
  32: { required: ["V56:39", "V56:15"], refs: ["V56:15"] },
};

export async function offlineReport(tab, version) {
  const meta = { version, batch: 1, mode: "mock", revision: hash(["offline-v1", version, tab, fixtures]).slice(0, 12) };
  if (tab === "memory") {
    const keys = ["02-basic", "02-semantic"];
    return memory({ ...(await mockMemory(keys)), ...meta }, keys);
  }
  assert.equal(tab, "knowledge");
  const cases = full.map((id) => {
    if (!fixtures[id]) return { id, status: "pending" };
    const { required, refs } = fixtures[id];
    const covered = required.every((anchor) => refs.includes(anchor));
    return { id, status: "completed", ms: null, tokens: 0, read: covered, cited: covered };
  });
  return knowledgeReport({
    ...meta,
    suite: knowledgeSuite,
    route: "B",
    model: "glm-5.3-flash",
    rubric: "vue-anchors-v1",
    questions,
    anchors,
    cases,
  });
}
