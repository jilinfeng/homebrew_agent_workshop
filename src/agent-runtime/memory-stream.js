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

export async function* memoryStream(source) {
  const blocks = new Map();
  for await (const event of source) {
    if (event.type === "done" || event.type === "error") {
      const key = event.type === "done" ? "message" : "error";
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
