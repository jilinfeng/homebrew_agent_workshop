import { join } from "node:path";
import { lazyStream } from "@earendil-works/pi-ai";
import { createWorker, modelProfile } from "../../src/agent-runtime/pi-session.js";
import { workbenchPrompt } from "../../src/workbench/chat/prompt.js";
import { prepareMemory } from "../../src/capabilities/memory-runtime.js";

export async function ask(run, question, notes) {
  const profile = modelProfile("deepseek", { DEEPSEEK_API_KEY: "p6-synthetic-only" }, "low");
  profile.authorize = async () => {};
  const start = performance.now();
  const memory = await prepareMemory(run, question, true);
  const recall = performance.now() - start;
  if (!memory.bind) throw Error("Memory unavailable");
  let injected = [],
    referenceIds = [],
    first,
    answer;
  const tools = [];
  memory.bind(profile, async (ctx) => {
    referenceIds = ctx.refs.map((r) => r.id);
    injected = ctx.refs.map((r) => notes.find((n) => n.id === r.id)?.title);
  });
  // Same Pi request preparation and authorization as the workbench.
  // Only the two read-only tools are made available. Billing is recorded
  // on the transport instead of writing chat charges to a fixture run.
  const usageMeter = {
    modelStream(stream, model, context, options, authorize, prepare) {
      return lazyStream(
        model,
        async () => {
          const request = await prepare(context, model);
          await authorize();
          return stream(model, request, { ...options, maxTokens: 1600 });
        },
        undefined,
        options?.signal
      );
    },
  };
  const worker = await createWorker({
    profile,
    runDir: join(process.env.P1_DATA_DIR, "runs", run.id),
    tools: memory.tools.filter((t) => t.name !== "memory_edit"),
    usageMeter,
    smokeContext: false,
    systemPrompt: workbenchPrompt("zh-CN"),
  });
  const { session } = await worker.openSession();
  const unsubscribe = session.subscribe((e) => {
    if (
      e.type === "message_update" &&
      e.assistantMessageEvent.type === "text_delta" &&
      e.assistantMessageEvent.delta
    )
      first ??= performance.now();
    if (e.type === "tool_execution_end")
      tools.push({
        tool: e.toolName,
        failed: !!e.isError,
        notes: notes.filter((n) => JSON.stringify(e.result).includes(n.id)).map((n) => n.title),
      });
    if (e.type === "message_end" && e.message.role === "assistant") answer = e.message;
  });
  const timer = setTimeout(() => void session.abort(), 90000);
  try {
    await session.prompt(question, { expandPromptTemplates: false });
    await session.waitForIdle();
    if (!answer) throw Error("No Pi reply");
    return {
      question,
      injected,
      referenceIds,
      tools,
      complete: answer.stopReason === "stop" && !!first,
      recall,
      ttft: first ? first - start : null,
      ms: performance.now() - start,
      answer: answer.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join(""),
    };
  } finally {
    clearTimeout(timer);
    unsubscribe();
    session.dispose();
  }
}
