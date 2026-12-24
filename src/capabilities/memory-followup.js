import { generalPreference, impersonalQuestion } from "./memory-relevance.js";
import { outsideScope, searchMemories, subjectHint } from "./memory.js";
import { compareClaims, parseClaim } from "./memory-claims.js";
import { frameMatch, openFrame } from "./memory-nli.js";

const topicShiftPattern = /(?:换个话题|换一?个问题|另外问|顺便问|题外话|扯远了|不说这个|先不管这个|帮我挑|推荐一?款|挑一?款|介绍一下|科普一下)/u;
const pastAgreementPattern = /(?:之前|上次|原来|当初|按原).{0,8}(?:约定|规定|规则|怎么定|定的|习惯|要求)|我的.{0,8}(?:习惯|偏好|约定)/u;
const followupSignalPattern = /(?:这里|这个|这些|那个|那边|刚才|上面|前面|大小写|怎么打|怎么排|排在哪|放哪|怎么处理|该做什么|对不对|对吗|行不行|合规吗|符合吗|按什么|用什么|怎么写|格式|顺序)/u;
const pureDeicticPattern = /(?:这里|这个|这些|那个|那边|刚才|上面|前面|它们|它|对不对|对吗|行不行|合规吗|符合吗)/u;

// Words that are too common to corroborate a subject match between a prior turn and a follow-up.
const commonTerms = new Set((
  "什么 怎么 如何 之前 上次 原来 当初 约定 规则 规定 要求 习惯 偏好 项目 本项 " +
  "这个 那个 这里 那里 这些 那些 刚才 上面 前面 帮我 请问 一般 通常 默认 整理 " +
  "检查 调整 回顾 应该 可以 需要 进行 处理 方式 方法 时候 地方 问题 还是 不是"
).split(" "));

export function isTopicShift(text) {
  return typeof text === "string" && topicShiftPattern.test(text.normalize("NFKC"));
}

export function asksPastAgreement(text) {
  return typeof text === "string" && pastAgreementPattern.test(text.normalize("NFKC"));
}

export function hasFollowupSignal(text) {
  if (typeof text !== "string") return false;
  const normalized = text.normalize("NFKC").trim();
  if (!normalized || normalized.length > 48) return false;
  return asksPastAgreement(normalized) || followupSignalPattern.test(normalized);
}

// Detect pasted code blocks, JSON/logs, or tabular dumps so we skip over them when looking back.
export function isCodeOrDataTurn(text) {
  if (typeof text !== "string") return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/```[\s\S]*```/u.test(trimmed) || trimmed.startsWith("```")) return true;
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length > 3) {
    const codeLike = lines.filter((line) =>
      /^\s*(?:const|let|var|function|class|import|export|def|return|if|for|while|[{}\[\]|;]|\/\/|#|\*|\d+[:.\t])/u.test(line) ||
      /[{}[\];=<>]{2,}/u.test(line) ||
      /^\s*[-|+].*[-|+]\s*$/u.test(line)
    ).length;
    if (codeLike * 2 >= lines.length) return true;
  }
  const hanBigrams = [...trimmed.matchAll(/(?=(\p{Script=Han}{2}))/gu)].length;
  return hanBigrams === 0;
}

function significantTerms(text) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const terms = new Set();
  for (const match of normalized.matchAll(/[a-z0-9_]{2,}/gu)) terms.add(match[0]);
  for (const match of normalized.matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
    const gram = match[1];
    if (!commonTerms.has(gram)) terms.add(gram);
  }
  return terms;
}

// Check whether a single-note turn match is meaningfully related to the current follow-up,
// avoiding unrelated objects such as "请帮我挑文具" leaking into invoice/code/sleep questions.
const domainGroups = [
  ["睡", "入睡", "睡觉", "休息", "晚上", "睡前", "关灯"],
  ["构建", "编译", "打包", "部署", "ci", "出错", "失败", "报错"],
  ["发票", "打印", "双面", "单面"],
  ["页码", "页脚", "页眉", "排版"],
  ["常量", "命名", "代码风格", "大小写", "规范"],
];

function sharesDomain(left, right) {
  const a = left.normalize("NFKC").toLowerCase();
  const b = right.normalize("NFKC").toLowerCase();
  return domainGroups.some((group) =>
    group.some((term) => a.includes(term)) && group.some((term) => b.includes(term))
  );
}

function validForTopic(note, topic) {
  if (outsideScope(topic, note)) return false;
  const parsed = parseClaim(topic);
  const old = parseClaim(note.content);
  if (parsed) {
    const cmp = compareClaims(parsed, old);
    if (cmp !== "equivalent" && cmp !== "unknown") return false;
  } else {
    const statement = openFrame(topic);
    const frame = !old && openFrame(note.content);
    const match = frameMatch(statement, frame);
    if ((match || subjectHint(topic, old, frame)) < 0) return false;
  }
  return true;
}

function nonGeneral(notes) {
  return notes.filter((note) => !generalPreference(note));
}

function isPureDeicticFollowup(topic) {
  const normalized = topic.normalize("NFKC").trim();
  if (!pureDeicticPattern.test(normalized)) return false;
  // Strip common deictic and interrogative words; if no independent noun remains, it refers back.
  const stripped = normalized
    .replace(/^(?:请问|请|那|那么|这个|这些|这里|刚才|上面|前面|关于|检查|看看|确认)/gu, "")
    .replace(/(?:这里|这个|这些|那个|那边|刚才|上面|前面|它们|它|的|对不对|对吗|行不行|合规吗|符合吗|可以吗|吗|呢|？|\?|。|，|,| )/gu, "");
  return stripped.length <= 4;
}

/**
 * Resolve a short follow-up query using up to the last 3 same-session, same-project user prompts.
 * Never returns or splices historical prompt text into the model prompt; only returns matched notes
 * and a bounded diagnostic status.
 */
export function extractFollowupContext(allVisible, topic, historyPrompts = [], options = {}) {
  if (!Array.isArray(allVisible) || !allVisible.length || !topic?.trim()) {
    return { status: "none", notes: null };
  }
  const excludedIds = options?.excludedIds ?? new Set();
  const normalized = topic.normalize("NFKC").trim();
  const asksPast = asksPastAgreement(normalized);
  if (isTopicShift(normalized) && !asksPast) {
    return { status: "topic_shift", notes: null };
  }

  // Compute raw lexical matches on the un-excluded set so an excluded primary note
  // cannot silently fall back to a neighbouring note from the same domain.
  const fromTopic = nonGeneral(searchMemories(allVisible, normalized, false))
    .filter((note) => validForTopic(note, normalized));
  if (fromTopic.length && excludedIds.has(fromTopic[0].id)) {
    return { status: "none", notes: [] };
  }

  const hasSignal = hasFollowupSignal(normalized);
  const recent = Array.isArray(historyPrompts) ? historyPrompts.slice(-3) : [];
  if (!hasSignal && !asksPast) {
    return { status: "no_signal", notes: null };
  }
  if (!recent.length) {
    const allowedTopic = fromTopic.filter((note) => !excludedIds.has(note.id));
    if (allowedTopic.length > 1) {
      return { status: "ambiguous", ambiguousIds: allowedTopic.map((n) => n.id), notes: [] };
    }
    if (asksPast && !allowedTopic.length) {
      return { status: "missing_agreement", notes: [] };
    }
    return { status: "none", notes: null };
  }

  const pureDeictic = isPureDeicticFollowup(normalized);
  const topicTerms = significantTerms(normalized);

  // Walk backwards through up to 3 previous user turns; skip pasted code/data turns and stop at topic shifts.
  for (let offset = recent.length - 1; offset >= 0; offset--) {
    const turn = recent[offset];
    if (typeof turn !== "string" || isCodeOrDataTurn(turn)) continue;

    const shiftBoundary = isTopicShift(turn);
    const fromTurn = nonGeneral(searchMemories(allVisible, turn, false))
      .filter((note) => validForTopic(note, normalized));

    if (fromTurn.length) {
      const turnIds = new Set(fromTurn.map((n) => n.id));
      const intersection = fromTopic.filter((note) => turnIds.has(note.id));
      if (intersection.length === 1) {
        if (excludedIds.has(intersection[0].id)) {
          return { status: "none", notes: [] };
        }
        return {
          status: "applied",
          notes: intersection,
          turnsBack: recent.length - offset,
        };
      }
      if (intersection.length > 1) {
        const remaining = intersection.filter((note) => !excludedIds.has(note.id));
        if (!remaining.length) return { status: "none", notes: [] };
        if (remaining.length === 1) {
          return {
            status: "applied",
            notes: remaining,
            turnsBack: recent.length - offset,
          };
        }
        return {
          status: "ambiguous",
          ambiguousIds: remaining.map((n) => n.id),
          notes: [],
          turnsBack: recent.length - offset,
        };
      }
      if (excludedIds.has(fromTurn[0].id)) {
        return { status: "none", notes: [] };
      }
      // If the prior turn uniquely anchors one note, only allow it when the follow-up is either
      // a pure deictic reference ("这里对吗?") or shares a clear task/domain relation with the turn/note.
      if (fromTurn.length === 1) {
        const candidate = fromTurn[0];
        const noteText = `${candidate.title} ${candidate.summary ?? ""} ${candidate.content}`;
        const turnTerms = significantTerms(turn);
        const termOverlap = [...topicTerms].some((t) => turnTerms.has(t));
        const domainOverlap = sharesDomain(normalized, `${turn} ${noteText}`);
        const allowWithoutTopicHit = (pureDeictic || domainOverlap || termOverlap) &&
          (fromTopic.length === 0 || pureDeictic);
        if (allowWithoutTopicHit) {
          if (excludedIds.has(candidate.id)) {
            return { status: "none", notes: [] };
          }
          return {
            status: "applied",
            notes: [candidate],
            turnsBack: recent.length - offset,
          };
        }
      }
    }

    // Do not cross an explicit topic shift into earlier unrelated turns.
    if (shiftBoundary) break;
  }

  // History did not resolve an ambiguous match on the current question.
  const allowedTopic = fromTopic.filter((note) => !excludedIds.has(note.id));
  if (allowedTopic.length > 1) {
    return { status: "ambiguous", ambiguousIds: allowedTopic.map((n) => n.id), notes: [] };
  }
  if (asksPast && !allowedTopic.length) {
    return { status: "missing_agreement", notes: [] };
  }
  if (impersonalQuestion(normalized)) {
    return { status: "none", notes: null };
  }
  return { status: "none", notes: null };
}
