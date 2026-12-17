// Per-request projections and ledger charges have different denominators.
export const segments = [
  ["systemTokens", "系统提示", "#254e91"], ["historyTokens", "历史消息", "#357b88"],
  ["userTokens", "当前输入", "#8a5cac"], ["memoryTokens", "记忆与指引", "#b26325"],
  ["definitionTokens", "工具定义", "#5064bd"], ["resultTokens", "工具结果", "#347455"],
  ["assistantTokens", "本轮续答", "#7b6874"],
];

export function reportedInput({ quality, trace }) {
  return quality === "reported" && Number.isSafeInteger(trace?.input) && Number.isSafeInteger(trace.cached)
    ? trace.input + trace.cached : null;
}
const delta = (a,b) => Number.isFinite(a) && Number.isFinite(b) ? b-a : null;

function compare(previous, current, crossTurn = false) {
  if (!previous || previous.model !== current.model || previous.trace.messages == null ||
      current.trace.messages == null || (crossTurn ? current.trace.history !== "continued" :
        !current.trace.history || previous.trace.history !== current.trace.history)) return null;
  return {
    from: previous.round,
    messages: current.trace.messages - previous.trace.messages,
    input: delta(reportedInput(previous), reportedInput(current)),
    parts: crossTurn ? [] : segments.map(([key,label]) => [label,delta(previous.trace[key],current.trace[key])]),
  };
}

export function summarizeContext(rows) {
  const stats = { requests: 0, dialogs: 0, summaries: 0, unclassified: 0, completed: 0,
    reported: 0, estimated: 0, unknown: 0, pending: 0, charged: 0, summaryTokens: 0, reads: 0, repeats: 0 };
  let previous, boundary, lastModel, reads = 0;
  const entries = rows.map((row,index) => {
    const entry = { ...row, anchor: "context-op-" + index };
    const t = row.trace;
    if (!stats.failure && (t?.failure || row.outcome === "failed" || row.state === "denied")) stats.failure = entry.anchor;
    if (row.metric !== "model") {
      if (["read","kb_read","memory_read"].includes(row.tool) && row.outcome === "completed") {
        stats.reads++;
        reads++;
        if (t?.repeatRead === 1) stats.repeats++;
      }
      return entry;
    }
    lastModel = entry;
    entry.round = ++stats.requests;
    if (t?.stage === "sent") {
      if (row.quality === "reported") stats.reported++;
      else if (row.quality === "estimated") stats.estimated++;
      else stats.unknown++;
    }
    if (row.state === "reserved" || row.state === "started") stats.pending++;
    else stats.charged += row.charged ?? 0;
    if (!["dialog","summary"].includes(t?.phase)) {
      stats.unclassified++;
      previous = boundary = undefined;
      return entry;
    }
    if (t.compressionAt && t.compressionState === "completed") stats.completed++;
    if (t.phase === "summary") {
      stats.summaries++;
      stats.summaryTokens += row.charged ?? 0;
      if (!boundary) boundary = { previous, count: 0 };
      boundary.count++;
      if (t.compressionAt) entry.groupSize = boundary.count;
    }
    if (t.phase === "dialog") {
      stats.dialogs++;
      if (t.stage === "sent") {
        if (previous) entry.diff = compare(previous,entry);
        const input = reportedInput(entry);
        if (input != null && (!stats.peak || input > stats.peak.value)) stats.peak = { value: input, anchor: entry.anchor };
        if (t.resultTokens > (stats.tools?.value ?? 0)) stats.tools = { value: t.resultTokens, anchor: entry.anchor };
        if (entry.diff) {
          entry.diff.reads = reads;
          entry.diff.results = delta(previous.trace.resultTokens,t.resultTokens);
        }
        reads = 0;
        previous = entry;
      } else previous = undefined;
      boundary = undefined;
    }
    if (row.next) {
      const base = t.phase === "summary" ? boundary?.previous : previous;
      entry.nextDiff = compare(base, { model: row.next.model, quality: row.next.quality, trace: row.next }, true);
    }
    if (t.compressionAt) boundary = undefined;
    return entry;
  });
  if (lastModel?.trace?.compressionAt === "after") lastModel.trailing = true;
  return { stats, entries };
}
