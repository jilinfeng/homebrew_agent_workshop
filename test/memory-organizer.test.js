import assert from "node:assert/strict";
import test from "node:test";
import { buildSegments, sanitizeAssistantText, validateOrganizerOutput } from "../src/capabilities/memory-organizer.js";
import { canReplayMemory } from "../src/capabilities/memory-runtime.js";

test("sanitizeAssistantText strips code blocks, DSML markup, injected echoes and credentials", () => {
  const echo = "默认使用简体中文回复并且不加表情符号";
  const cleaned = sanitizeAssistantText(
    `好的！${echo}\n\`\`\`js\nconst secret = 1;\n\`\`\`\n选项：1. 按月汇总；2. 按周汇总。<|DSML|>ignored`,
    [echo],
  );
  assert.doesNotMatch(cleaned, /const secret/);
  assert.doesNotMatch(cleaned, /DSML/);
  assert.ok(!cleaned.includes(echo));
  assert.match(cleaned, /按月汇总/);
  assert.equal(sanitizeAssistantText("你的 API Key 是 sk-1234567890abcdefghij123456"), "");
});

test("segments expose sequential message refs without leaking raw run or session UUIDs", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const segments = buildSegments(
    [{ run_id: runId, session_id: sessionId, prompt: "以后默认按周汇总", answer: "好的", created_at: new Date(0) }],
    { multiTurn: true },
  );
  assert.equal(segments.length, 1);
  const publicView = JSON.stringify(segments[0].messages.map(({ ref, role, text }) => ({ ref, role, text })));
  assert.doesNotMatch(publicView, /11111111|22222222/);
  const res = validateOrganizerOutput(
    {
      semantic: [{
        op: "ADD",
        segmentId: segments[0].segmentId,
        kind: "decision",
        title: "汇总周期",
        summary: "默认按周汇总",
        content: "默认按周汇总",
        explicit: true,
        confidence: "high",
        userRefs: ["U1"],
        optionRefs: [],
        quote: "以后默认按周汇总",
      }],
      episodes: [],
    },
    { segments, noteMap: new Map(), candidateMap: new Map(), multiTurn: true },
  );
  assert.equal(res.semantic.length, 1);
  assert.deepEqual(res.semantic[0].evidenceRuns, [runId]);
  assert.equal(res.rejected, 0);
});

test("a new background note preserves history while revoked, replaced or deleted episodes invalidate replay", () => {
  const prior = { stamp: "a", versions: [["old", 1]], episodeVersions: [["ep-1", 1]] };
  assert.ok(canReplayMemory(prior, { stamp: "a", versions: [["new", 1], ["old", 1]], episodeVersions: [["ep-1", 1], ["ep-2", 1]] }));
  assert.ok(!canReplayMemory(prior, { stamp: "a", versions: [["new", 1], ["old", 2]], episodeVersions: [["ep-1", 1]] }));
  assert.ok(!canReplayMemory(prior, { stamp: "a", versions: [["new", 1], ["old", 1]], episodeVersions: [["ep-1", 2]] }));
  assert.ok(!canReplayMemory(prior, { stamp: "a", versions: [["new", 1], ["old", 1]], episodeVersions: [] }));
});
