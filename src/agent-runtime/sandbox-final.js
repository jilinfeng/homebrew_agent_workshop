import { lazyStream } from "@earendil-works/pi-ai";

const instruction = "The sandbox for this run is permanently unavailable. Give the user your final answer now, " +
  "using only the evidence already obtained. Preserve useful results, state what remains unverified or incomplete, " +
  "and do not claim unconfirmed writes or deliveries. No tools, tool markup or retries.";

// Only change the provider request. Pi stores tool declarations in system
// messages, including deltas from earlier turns of a reopened session.
function finalContext(context) {
  return {
    systemPrompt: (context.systemPrompt ?? "") + "\n" + instruction,
    messages: context.messages.map(message => {
      if (message.role !== "system") return message;
      const { toolsAdded, toolsRemoved, ...policy } = message;
      return policy;
    }),
  };
}

// Hold the last answer until the provider finishes. Even with no tool schemas
// a provider may return native calls or DSML. Never feed those back to Pi.
async function* finalAnswer(source, state) {
  for await (const event of source) {
    if (event.type === "error") {
      yield event;
      return;
    }
    if (event.type !== "done") continue;
    const original = event.message;
    const complete = ["stop", "toolUse"].includes(original.stopReason);
    const answer = original.content.filter(p => p.type === "text").map(p => p.text).join("")
      .split(/<[|｜]+DSML|<tool_call\b/i, 1)[0];
    const fallback = state.locale === "en"
      ? "The sandbox became unavailable. I couldn't finish or verify the remaining work."
      : "沙箱已失效，剩余工作未能完成或验证。";
    const needsFallback = complete && !answer.trim();
    state.final = needsFallback ? "fallback" : complete ? "answered" : "incomplete";
    const text = needsFallback ? fallback : answer;
    const message = { ...original, content: text ? [{ type: "text", text }] : [],
      stopReason: complete ? "stop" : original.stopReason };
    yield { type: "start", partial: { ...message, content: [] } };
    if (text) {
      yield { type: "text_start", contentIndex: 0, partial: message };
      yield { type: "text_delta", contentIndex: 0, delta: text, partial: message };
      yield { type: "text_end", contentIndex: 0, content: text, partial: message };
    }
    yield { type: "done", reason: message.stopReason, message };
  }
}

export function sandboxFinalStream(state, normal, dispatch) {
  return (model, context, options) => {
    if (!state.failure) return normal(model, context, options);
    return lazyStream(model, async () => {
      state.signal.throwIfAborted();
      options?.signal?.throwIfAborted();
      if (state.final) throw new Error("Sandbox final reply already requested");
      state.final = "requested";
      return finalAnswer(dispatch(model, finalContext(context), options), state);
    }, undefined, options?.signal ?? state.signal);
  };
}

// Run before approvals and side effects for the remainder of a sequential batch.
export function sandboxToolGuard(state) {
  return pi => pi.on("tool_call", () => {
    if (state.failure) return { block: true, reason: "Sandbox unavailable. Skipped without execution." };
  });
}
