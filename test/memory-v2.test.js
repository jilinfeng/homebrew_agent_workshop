import assert from "node:assert/strict";
import test from "node:test";
import { hasCredential } from "../src/capabilities/memory-credentials.js";
import { buildSegments, selectBatchSegments, validateOrganizerOutput } from "../src/capabilities/memory-organizer.js";
import { DEFAULT_POLICY_PROMPT, resolveEffectivePolicy, validatePolicyText } from "../src/capabilities/memory-policy.js";
import { isRetrospectiveQuery, parseDateBoundary, scoreEpisodes } from "../src/capabilities/memory-episodes.js";
import { cosineSimilarity, normalizeEmbeddingConfig, scoreByVector } from "../src/capabilities/memory-embeddings.js";
import { selectEpisodesForContext } from "../src/capabilities/memory-runtime.js";

test("hasCredential catches high-confidence secrets without false positives on ordinary numbers or prose", () => {
  const positives = [
    "-----BEGIN RSA PRIVATE KEY-----\nabc",
    "token sk-1234567890abcdefghijklmnop",
    "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
    "AKIA1234567890ABCDEF",
    "Authorization: Bearer abcdefghijklmnopqrstuvwx",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    "my seed phrase is apple banana",
    "please save my recovery-phrase",
    "password: MySecretValue1",
    "pin=4829",
    "otp: 918273",
    "验证码是 849201",
    "门禁码是 1234",
    "联系手机号 13812345678",
    "身份证 11010519491231002X",
    "银行卡 6222021234567890123", // wait, let's use a valid Luhn card below
  ].slice(0, -1);
  // Valid Luhn 16-digit test number: 4532015112830366
  positives.push("card 4532015112830366");
  for (const text of positives) {
    assert.equal(hasCredential(text), true, `expected credential match: ${text}`);
  }

  const negatives = [
    "2026年目标增长30%",
    "服务端口 3000，超时 500 毫秒",
    "版本号升级到 0.14.0",
    "工作日 18:00 结束营业",
    "密码有效期 30 天",
    "Please follow the password policy for all accounts",
    "带看十二组，新增客户六位，维护房源八套",
    "以后我的报表统一按周汇总，金额 500 以上标红",
  ];
  for (const text of negatives) {
    assert.equal(hasCredential(text), false, `unexpected credential match: ${text}`);
  }
});

test("buildSegments splits on excluded runs, byte limits and credential turns with deterministic IDs", () => {
  const sid = "11111111-1111-4111-8111-111111111111";
  const r1 = "00000000-0000-4000-8000-000000000001";
  const rSkip = "00000000-0000-4000-8000-000000000002";
  const r2 = "00000000-0000-4000-8000-000000000003";
  const rows = [
    { run_id: r1, session_id: sid, prompt: "第一句", answer: "选项A和B", created_at: new Date(1000) },
    { run_id: r2, session_id: sid, prompt: "以后选第二个", answer: "好的", created_at: new Date(3000) },
  ];
  const order = new Map([[sid, [r1, rSkip, r2]]]);
  const split = buildSegments(rows, { multiTurn: true, sessionOrderMap: order });
  assert.equal(split.length, 2);
  assert.deepEqual(split[0].runIds, [r1]);
  assert.deepEqual(split[1].runIds, [r2]);
  const splitAgain = buildSegments(rows, { multiTurn: true, sessionOrderMap: order });
  assert.equal(split[0].segmentId, splitAgain[0].segmentId);

  // Credential turn breaks contiguous segment and is omitted.
  const credRows = [
    { run_id: r1, session_id: sid, prompt: "第一句", created_at: new Date(1000) },
    { run_id: rSkip, session_id: sid, prompt: "验证码是 849201", created_at: new Date(2000) },
    { run_id: r2, session_id: sid, prompt: "第三句", created_at: new Date(3000) },
  ];
  const credSplit = buildSegments(credRows, { multiTurn: false });
  assert.equal(credSplit.length, 2);
  assert.ok(!credSplit.some((s) => s.runIds.includes(rSkip)));

  // Large runs split at maxBytes (8000 bytes default).
  const bigRows = Array.from({ length: 4 }, (_, i) => ({
    run_id: `00000000-0000-4000-8000-00000000010${i}`,
    session_id: sid,
    prompt: "甲".repeat(1200), // 3600 UTF-8 bytes each
    created_at: new Date(i * 1000),
  }));
  const bigSplit = buildSegments(bigRows, { multiTurn: false });
  assert.ok(bigSplit.length >= 2);
});

test("selectBatchSegments preserves overflow segments for later batches and only drops invalid runs", () => {
  const rows = [
    { run_id: "r1", session_id: "s1", prompt: "第一段正常内容".repeat(40), created_at: new Date(1000) },
    { run_id: "r2", session_id: "s2", prompt: "验证码是 849201", created_at: new Date(2000) },
    { run_id: "r3", session_id: "s3", prompt: "第三段正常内容".repeat(40), created_at: new Date(3000) },
    { run_id: "r4", session_id: "s4", prompt: "第四段正常内容".repeat(40), created_at: new Date(4000) },
  ];
  const allSegments = buildSegments(rows, { multiTurn: false });
  assert.equal(allSegments.length, 3);
  // Limit batch to fit only the first segment; r3 and r4 must be deferred, NOT dropped.
  const { batchSegments, droppedRuns, deferredSegments } = selectBatchSegments(rows, allSegments, 1200);
  assert.equal(batchSegments.length, 1);
  assert.deepEqual(batchSegments[0].runIds, ["r1"]);
  assert.deepEqual(droppedRuns, ["r2"]);
  assert.deepEqual(deferredSegments.flatMap((s) => s.runIds), ["r3", "r4"]);
  // Default maxSegments cap (3) defers 4th segment even when byte budget has room.
  const manyRows = Array.from({ length: 5 }, (_, i) => ({
    run_id: `m${i}`, session_id: `ms${i}`, prompt: `第${i}条简短偏好`, created_at: new Date(i * 1000),
  }));
  const manySegs = buildSegments(manyRows, { multiTurn: false });
  const capped = selectBatchSegments(manyRows, manySegs, 100000);
  assert.equal(capped.batchSegments.length, 3);
  assert.equal(capped.deferredSegments.length, 2);
  assert.deepEqual(capped.droppedRuns, []);
  assert.match(DEFAULT_POLICY_PROMPT, /个人事实/);
});

test("validateOrganizerOutput recovers complete objects on truncated JSON only when allowTruncated is set", () => {
  const segs = buildSegments([
    { run_id: "r1", session_id: "s1", prompt: "我住在上海，喜欢喝美式咖啡。", created_at: new Date(1000) },
  ], { multiTurn: false });
  const segId = segs[0].segmentId;
  const truncated = `{"semantic":[{"op":"ADD","segmentId":"${segId}","kind":"fact","title":"居住城市","summary":"住在上海","content":"用户住在上海","explicit":true,"confidence":"high","userRefs":["U1"],"optionRefs":[],"quote":"我住在上海"},{"op":"ADD","segmentId":"${segId}","kind":"preference","title":"饮品","summary":"喜欢喝美式`;
  const strict = validateOrganizerOutput(truncated, { segments: segs, noteMap: new Map(), candidateMap: new Map(), multiTurn: false });
  assert.equal(strict.semantic.length, 0);
  assert.equal(strict.rejected, 1);
  const recovered = validateOrganizerOutput(truncated, {
    segments: segs, noteMap: new Map(), candidateMap: new Map(), multiTurn: false, allowTruncated: true,
  });
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.semantic.length, 1);
  assert.equal(recovered.semantic[0].title, "居住城市");
});

test("validateOrganizerOutput enforces option ordering, quotes, locks, degradation and episodes", () => {
  const sid = "11111111-1111-4111-8111-111111111111";
  const r1 = "00000000-0000-4000-8000-000000000001";
  const r2 = "00000000-0000-4000-8000-000000000002";
  const segments = buildSegments([
    { run_id: r1, session_id: sid, prompt: "给我两个方案", answer: "1. 按月汇总；2. 按周汇总。", created_at: new Date(1000) },
    { run_id: r2, session_id: sid, prompt: "以后按第二个，月底核对太晚了", answer: "好的", created_at: new Date(2000) },
  ], { multiTurn: true });
  const seg = segments[0];
  const activeNote = { id: "n1", revision: 2, kind: "decision", title: "报表周期", locked: false, sourceRun: "src", stage: "active" };
  const lockedNote = { id: "n2", revision: 1, kind: "decision", title: "锁定规则", locked: true, sourceRun: "src", stage: "active" };
  const cand = { id: "c1", kind: "preference", title: "语气", summary: "简短", content: "尽量简短", evidence: ["old-run"] };
  const noteMap = new Map([["M1", activeNote], ["R1", lockedNote]]);
  const candidateMap = new Map([["C1", cand]]);

  const validOut = validateOrganizerOutput({
    semantic: [
      // Valid option A1 (seq 1) before confirm U2 (seq 2)
      {
        op: "ADD", segmentId: seg.segmentId, kind: "decision", title: "报表周期", summary: "按周汇总",
        content: "报表按周汇总", explicit: true, confidence: "high",
        userRefs: ["U2"], optionRefs: ["A1"], quote: "以后按第二个，月底核对太晚了",
      },
      // Invalid order: option A2 (seq 3) AFTER confirm U1 (seq 0)
      {
        op: "ADD", segmentId: seg.segmentId, kind: "decision", title: "非法顺序", summary: "s",
        content: "c", explicit: true, confidence: "high",
        userRefs: ["U1"], optionRefs: ["A2"], quote: "给我两个方案",
      },
      // Medium-confidence UPDATE degrades to CONFLICT
      {
        op: "UPDATE", segmentId: seg.segmentId, target: "M1", targetRevision: 2,
        kind: "decision", title: "报表周期", summary: "按日", content: "报表按日汇总",
        explicit: true, confidence: "medium", userRefs: ["U2"], optionRefs: [], quote: "以后按第二个",
      },
      // Locked note UPDATE degrades to CONFLICT
      {
        op: "UPDATE", segmentId: seg.segmentId, target: "R1", targetRevision: 1,
        kind: "decision", title: "锁定规则", summary: "改", content: "新规则",
        explicit: true, confidence: "high", userRefs: ["U2"], optionRefs: [], quote: "以后按第二个",
      },
      // Candidate REINFORCE
      {
        op: "REINFORCE", segmentId: seg.segmentId, target: "C1",
        kind: "preference", title: "语气", summary: "简短", content: "尽量简短",
        explicit: false, confidence: "high", userRefs: ["U2"], optionRefs: [], quote: "月底核对太晚了",
      },
      // Missing/unverifiable quote rejected
      {
        op: "ADD", segmentId: seg.segmentId, kind: "preference", title: "伪造引用", summary: "s",
        content: "c", explicit: true, confidence: "high",
        userRefs: ["U2"], optionRefs: [], quote: "原文里根本没有这句话",
      },
      // Output credential rejected
      {
        op: "ADD", segmentId: seg.segmentId, kind: "preference", title: "凭据", summary: "s",
        content: "sk-1234567890abcdefghijklmnop", explicit: true, confidence: "high",
        userRefs: ["U2"], optionRefs: [], quote: "月底核对太晚了",
      },
    ],
    episodes: [{
      segmentId: seg.segmentId,
      title: "报表讨论",
      summary: "选择了按周汇总",
      decisions: [
        { text: "按周汇总", reason: "月底核对太晚", ref: "U2", quote: "以后按第二个，月底核对太晚了" },
        { text: "编造决策", reason: "无", ref: "U2", quote: "不存在的引用" },
      ],
      openItems: [
        { text: "编造待办", ref: "U1", quote: "不存在" },
      ],
    }],
  }, { segments, noteMap, candidateMap, multiTurn: true });

  assert.equal(validOut.semantic.length, 4);
  assert.equal(validOut.semantic[0].op, "ADD");
  assert.deepEqual(validOut.semantic[0].optionRuns, [r1]);
  assert.deepEqual(validOut.semantic[0].evidenceRuns, [r2]);
  assert.equal(validOut.semantic[1].op, "CONFLICT");
  assert.equal(validOut.semantic[2].op, "CONFLICT");
  assert.equal(validOut.semantic[3].op, "REINFORCE_CANDIDATE");
  assert.equal(validOut.rejected, 3);
  assert.equal(validOut.episodes.length, 1);
  assert.equal(validOut.episodes[0].decisions.length, 1);
  assert.equal(validOut.episodes[0].openItems.length, 0);

  // optionRefs and episodes are rejected/ignored when multiTurn is false.
  const noMulti = validateOrganizerOutput({
    semantic: [{
      op: "ADD", segmentId: seg.segmentId, kind: "decision", title: "报表周期", summary: "按周汇总",
      content: "报表按周汇总", explicit: true, confidence: "high",
      userRefs: ["U2"], optionRefs: ["A1"], quote: "以后按第二个",
    }],
    episodes: [{ segmentId: seg.segmentId, title: "t", summary: "s", decisions: [], openItems: [] }],
  }, { segments, noteMap, candidateMap, multiTurn: false });
  assert.equal(noMulti.semantic.length, 0);
  assert.equal(noMulti.episodes.length, 0);
  assert.equal(noMulti.rejected, 1);
});

test("memory-policy supports inherit, append, override and rejects credentials", () => {
  assert.equal(validatePolicyText("保留已确认的架构决策"), "保留已确认的架构决策");
  assert.throws(() => validatePolicyText("使用密钥 sk-1234567890abcdefghijklmnop"));
  assert.equal(resolveEffectivePolicy("全局策略", { mode: "inherit", policyPrompt: "ignored" }), "全局策略");
  assert.equal(resolveEffectivePolicy("全局策略", { mode: "append", policyPrompt: "项目补充" }), "全局策略\n\n[Project additions]\n项目补充");
  assert.equal(resolveEffectivePolicy("全局策略", { mode: "override", policyPrompt: "项目专属" }), "项目专属");
});

test("episodes stay silent on daily queries, bound retrospective injection and honor explicit date ranges", () => {
  assert.equal(isRetrospectiveQuery("今天怎么出报表"), false);
  assert.equal(isRetrospectiveQuery("最初为什么没选月报"), true);
  assert.equal(isRetrospectiveQuery("why did we reject monthly reports?"), true);

  const d1 = parseDateBoundary("2026-12-01", "Asia/Shanghai");
  const d2 = parseDateBoundary("2026-12-02", "Asia/Shanghai");
  assert.equal(d2 - d1, 86_400_000);
  assert.equal(d1.toISOString(), "2026-11-30T16:00:00.000Z");

  const now = Date.parse("2026-12-25T00:00:00Z");
  const old = { id: "old", title: "报表周期", summary: "月底核对太晚", occurredAt: "2026-09-01T00:00:00Z", revision: 1, projectId: null };
  const recent = { id: "new", title: "报表周期", summary: "月底核对太晚", occurredAt: "2026-12-20T00:00:00Z", revision: 1, projectId: null };
  assert.equal(scoreEpisodes([old, recent], "报表周期", { now })[0].id, "new");
  const explicitOrder = scoreEpisodes([old, recent], "报表周期", { explicitDateRange: true, now });
  assert.equal(explicitOrder.length, 2);

  assert.deepEqual(selectEpisodesForContext([recent], "今天怎么出报表").items, []);
  const many = Array.from({ length: 5 }, (_, i) => ({
    id: `00000000-0000-4000-8000-00000000000${i}`,
    title: "报表讨论",
    summary: "月报月底核对太晚，选按周汇总",
    occurredAt: `2026-12-2${i}T00:00:00Z`,
    revision: 1,
    projectId: null,
  }));
  const ctx = selectEpisodesForContext(many, "最初为什么没选月报");
  assert.ok(ctx.items.length >= 1 && ctx.items.length <= 2);
  assert.ok(Buffer.byteLength(JSON.stringify(ctx.values)) <= 400);
});

test("memory-embeddings normalizes config, computes cosine similarity and gates by model hash and dim", () => {
  const cfg = normalizeEmbeddingConfig({
    enabled: true,
    baseUrl: "http://127.0.0.1:11434/v1/",
    model: "bge-m3",
    dimensions: 16,
  });
  assert.ok(cfg && cfg.hash && cfg.baseUrl === "http://127.0.0.1:11434/v1");
  assert.equal(normalizeEmbeddingConfig({ enabled: true, baseUrl: "ftp://bad", model: "x", dimensions: 16 }), null);
  assert.equal(normalizeEmbeddingConfig({ enabled: true, baseUrl: "http://127.0.0.1/v1", model: "x", dimensions: 8 }), null);

  const a = Array(16).fill(0); a[0] = 1;
  const b = Array(16).fill(0); b[0] = 1;
  const c = Array(16).fill(0); c[1] = 1;
  assert.equal(cosineSimilarity(a, b), 1);
  assert.equal(cosineSimilarity(a, c), 0);

  const items = [
    { id: "match", embedding: b, embeddingModel: cfg.hash, embeddingDim: 16 },
    { id: "wrong-model", embedding: b, embeddingModel: "other", embeddingDim: 16 },
    { id: "wrong-dim", embedding: [1, 0], embeddingModel: cfg.hash, embeddingDim: 2 },
  ];
  const scored = scoreByVector(a, items, cfg);
  assert.equal(scored.get("match"), 1);
  assert.equal(scored.has("wrong-model"), false);
  assert.equal(scored.has("wrong-dim"), false);
});
