import test from "node:test";
import assert from "node:assert/strict";
import { matchSkills } from "../src/skill-match.js";
import { summaryTool } from "../src/capabilities/scripts.js";
import { readBackSample } from "../src/capabilities/document-text.js";

const short = { name: "stats", keywords: ["统计", "daily report"] };
const long = { name: "daily-stats", keywords: ["文本统计", "日报"] };

test("skill names outrank keywords, longer phrases win and ties stay ambiguous", () => {
  const skills = [short, long];
  assert.deepEqual(matchSkills("做文本统计", skills), [long]);
  assert.deepEqual(matchSkills("ＳＴＡＴＳ 文本统计", skills), [short]);
  assert.deepEqual(matchSkills("daily-stats", skills), [long]);
  assert.deepEqual(matchSkills("DAILY  Report", skills), [short]);
  assert.deepEqual(matchSkills("mystats", skills), []);
  const other = { name: "analysis", keywords: ["文本统计"] };
  assert.deepEqual(matchSkills("文本统计", [...skills, other]), [long, other]);
});

test("a manual latest version suppresses older triggers and disabled versions are ignored", () => {
  assert.deepEqual(matchSkills("stats", [{ ...short, manualOnly: true }, short]), []);
  assert.deepEqual(matchSkills("stats", [{ ...short, enabled: false }]), []);
});

test("registered script rejects arbitrary commands, oversized input, cancellation and revoked access", async () => {
  const controller = new AbortController();
  let calls = 0;
  const tool = summaryTool({}, controller.signal, Date.now() + 5000, () => {
    calls++;
    throw Error("revoked");
  });
  for (const args of [{ text: "abc", command: "other" }, { path: "/work/a" }, { text: "x".repeat(12001) }, { text: "" }])
    await assert.rejects(tool.execute("id", args), /invalidSkill/);
  assert.equal(calls, 0);
  await assert.rejects(tool.execute("id", { text: "abc" }), /revoked/);
  controller.abort();
  await assert.rejects(tool.execute("id", { text: "abc" }), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("document read-back preserves locations and marks truncation by block or character", () => {
  const locator = { page: 2 };
  const block = { locator, body: "总计 120.50" };
  assert.deepEqual(readBackSample([block]), { sample: [{ locator, text: block.body }], truncated: false });
  const many = readBackSample(Array(13).fill(block));
  assert.equal(many.sample.length, 12);
  assert.equal(many.truncated, true);
  const large = readBackSample([{ locator, body: "😀".repeat(801) }]);
  assert.equal(large.sample[0].text, "😀".repeat(800));
  assert.equal(large.truncated, true);
});
