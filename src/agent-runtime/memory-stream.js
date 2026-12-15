// A DSML invocation in assistant *text* is not a tool call. Keep native
// tool events intact and never reinterpret model text as an action.
const marker = /<[|｜]+DSML/i;
const prefix = /<(?:[|｜]+(?:D(?:SM?)?)?)?$/i;
const unavailable = "未能完成记忆查询，暂时无法确认这项约定。";

function safeText(text, end) {
  const start = text.search(marker);
  if (start < 0) return end ? text : text.replace(prefix, "");
  const before = text.slice(0, start);
  return before.trim() ? before : before + unavailable;
}

function clean(message, end) {
  return {
    ...message,
    content: message.content.map((part) =>
      part.type === "text" ? { ...part, text: safeText(part.text, end) } : part
    ),
  };
}

function missedLookup(result) {
  if (result.toolName !== "memory_search" && result.toolName !== "memory_read") return false;
  if (result.isError) return true;
  if (result.content?.length !== 1 || result.content[0].type !== "text") return false;
  try {
    const value = JSON.parse(result.content[0].text);
    // Parallel calls beyond the per-turn limit return a structured sentinel.
    if (result.toolName === "memory_read") return value?.exhausted === true && Object.keys(value).length === 1;
    const rows = value?.exhausted === true ? value.results : value;
    return Array.isArray(rows) && rows.length === 0;
  } catch {
    return false;
  }
}

// Only a failed or empty, read-only lookup in this turn can be discarded.
// Keep system policy, including Pi's system deltas, but no tool definitions.
export function recoveryContext({ messages = [], systemPrompt = "" }) {
  const index = messages.findLastIndex(m => m.role === "user");
  if (index < 0 || messages.at(-1).role !== "toolResult") return;
  if (!messages.slice(index + 1).filter(m => m.role === "toolResult").every(missedLookup)) return;
  const policy = messages.filter(m => m.role === "system")
    .map(({ toolsAdded, toolsRemoved, ...rest }) => rest);
  return {
    systemPrompt: systemPrompt + "\nAnswer the current task directly using only the supplied facts. " +
      "Do not call tools, claim actions or invent missing details. Ask only for essential missing facts.",
    messages: [...policy, messages[index]],
  };
}

// Hold only a possible failure prefix. Once ordinary text starts, stream it
// immediately. Do not publish a failed draft to the UI or the Pi transcript.
export async function* memoryStream(source, retry) {
  if (!retry) return yield* filtered(source);
  let pending = [], text = "";
  const diagnostics = { filtered: false };
  for await (const event of filtered(source, diagnostics)) {
    if (!pending) {
      yield event;
      continue;
    }
    if (event.type === "text_delta") text += event.delta;
    if (event.type === "done") {
      const { content, usage, stopReason } = event.message;
      const answer = content.filter(p => p.type === "text").map(p => p.text).join("").trim();
      if (stopReason === "stop" && answer === unavailable && !content.some(p => p.type === "toolCall")) {
        console.warn("Memory lookup reply discarded", diagnostics);
        for await (const next of filtered(retry(usage))) {
          if (next.type.startsWith("toolcall") || next.message?.content.some(p => p.type === "toolCall"))
            throw new Error("Unexpected tool call in direct answer");
          yield next;
        }
        return;
      }
    }
    pending.push(event);
    if (!unavailable.startsWith(text.trim()) || event.type === "done" || event.type === "error" ||
        event.type.startsWith("toolcall")) {
      yield* pending;
      pending = null;
    }
  }
}

async function* filtered(source, diagnostics) {
  const blocks = new Map();
  for await (const event of source) {
    if (event.type === "done" || event.type === "error") {
      const key = event.type === "done" ? "message" : "error";
      if (diagnostics) diagnostics.filtered = event[key].content.some(p => p.type === "text" && marker.test(p.text));
      yield { ...event, [key]: clean(event[key], true) };
      continue;
    }
    // Providers may mutate partial in place, even after dispatch.
    const partial = clean(event.partial, event.type === "text_end");
    const index = event.contentIndex;
    if (event.type === "text_delta") {
      const state = blocks.get(index) ?? { pending: "", sent: false };
      if (state.hidden) continue;
      const text = state.pending + event.delta;
      state.hidden = marker.test(text);
      const delta = state.hidden && state.sent ? text.slice(0, text.search(marker)) : safeText(text, false);
      state.sent ||= !!delta.trim();
      state.pending = state.hidden ? "" : text.slice(delta.length);
      blocks.set(index, state);
      if (delta) yield { ...event, delta, partial };
    } else if (event.type === "text_end") {
      const pending = blocks.get(index)?.pending;
      if (pending) yield { type: "text_delta", contentIndex: index, delta: pending, partial };
      blocks.delete(index);
      yield { ...event, content: safeText(event.content, true), partial };
    } else yield { ...event, partial };
  }
}
