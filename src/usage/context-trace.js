// Project a provider payload to bounded metadata. No prompts, arguments, URLs,
// filenames, provider errors or generated text may cross this boundary.
export const estimateTokens = value => {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  let units = 0;
  for (let i = 0; i < text.length; i++) units += text.charCodeAt(i) < 128 ? 1 : 4;
  return Math.ceil(units / 4);
};
const estimate = estimateTokens;

export function payloadTrace(payload, injected = "", guidance = "") {
  const messages = payload.messages;
  if (!Array.isArray(messages)) return {};
  const calls = new Map();
  const current = messages.findLastIndex(m => m.role === "user");
  const trace = { outline: "", messages: messages.length, tools: payload.tools?.length ?? 0, images: 0,
    systemTokens: 0, memoryTokens: 0, historyTokens: 0, userTokens: 0,
    definitionTokens: payload.tools?.length ? estimate(payload.tools) : 0,
    resultTokens: 0, kbResultTokens: 0, memoryResultTokens: 0, assistantTokens: 0, historyMessages: 0 };
  for (const [i, message] of messages.entries()) {
    const system = ["system", "developer"].includes(message.role);
    if (i < 128) trace.outline += system ? "S" : message.role === "user" ? "U" :
      message.role === "tool" ? "T" : message.role === "assistant" ? "A" : "X";
    const field = system ? "systemTokens" : i < current ? "historyTokens" :
      message.role === "user" ? "userTokens" : message.role === "tool" ? "resultTokens" : "assistantTokens";
    if (field === "historyTokens") trace.historyMessages++;
    // Match only preceding calls in the same turn. Never persist identifiers.
    if (i > current && message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (typeof call?.id === "string" && call.id)
          calls.set(call.id, calls.has(call.id) ? null : call.function?.name);
      }
    }
    const priorResults = trace.resultTokens;
    const parts = Array.isArray(message.content) ? message.content : [message.content];
    for (const part of parts) {
      if (part?.type === "image_url") { trace.images++; continue; }
      let text = typeof part === "string" ? part : part?.text ?? "";
      if (system) for (const fragment of [injected, guidance]) {
        if (fragment && text.includes(fragment)) {
          text = text.replace(fragment, "");
          trace.memoryTokens += estimate(fragment);
        }
      }
      trace[field] += estimate(text);
    }
    if (message.tool_calls) trace[field] += estimate(message.tool_calls);
    if (field === "resultTokens") {
      const name = calls.get(message.tool_call_id);
      const size = trace.resultTokens - priorResults;
      if (name === "kb_search" || name === "kb_read") trace.kbResultTokens += size;
      if (["memory_search","memory_read","memory_edit"].includes(name)) trace.memoryResultTokens += size;
    }
  }
  return trace;
}

export function knowledgeTrace(state) {
  if (!state) return {};
  const trace = state.trace ?? [];
  return { libraries: state.sources?.length ?? 0, candidates: state.choices?.length ?? 0,
    evidence: Object.keys(state.evidence ?? {}).length, evidenceBytes: state.bytes ?? 0,
    overBudget: trace.reduce((n,t) => n + (t.overBudget ?? 0), 0),
    stale: trace.reduce((n,t) => n + (t.stale ?? 0), 0),
    expansions: trace.filter(t => t.name === "kb_read").length };
}

export function failureReason(error, signal) {
  if (signal?.aborted || error?.stopReason === "aborted") return "aborted";
  const message = String(error?.errorMessage ?? error?.message ?? "");
  if (/timeout|timed out/i.test(message)) return "timeout";
  if (/429|rate.limit/i.test(message)) return "rate";
  if (/401|403|unauthorized|forbidden/i.test(message)) return "authorization";
  if (/context.length|context.window|too many tokens/i.test(message)) return "overflow";
  if (/fetch failed|ECONN|network/i.test(message)) return "network";
  return "failed";
}

// Keep selected entries first. Short IDs allow correlation without copying content.
export function memoryTrace(items, visible, ranked, selected, included, override, details = {}) {
  const ids = list => new Set(list.map(item => item.id));
  const shown = ids(visible), scored = ids(ranked), chosen = ids(selected), sent = ids(included);
  const notes = [];
  for (const id of ids([...selected, ...ranked, ...items])) {
    if (!/^[a-f0-9]{8}-/i.test(id)) continue;
    const reason = details.permission ? "permission"
      : override ? "override"
      : sent.has(id) ? "included"
      : chosen.has(id) || details.budgetSkipped?.has(id) ? "budget"
      : scored.has(id) || details.limitSkipped?.has(id) ? "limit"
      : details.ambiguous?.has(id) ? "ambiguous"
      : details.omitted?.has(id) ? "omitted"
      : details.impersonal && shown.has(id) ? "impersonal"
      : shown.has(id) ? "irrelevant"
      : "filtered";
    notes.push([id.slice(0, 8).toLowerCase(), reason]);
    if (notes.length === 20) break;
  }
  return notes;
}
