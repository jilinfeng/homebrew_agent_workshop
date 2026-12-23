import { createHash, randomUUID } from "node:crypto";

const names = new Set(["read", "write", "edit", "bash", "import_workspace_file", "save_workspace_file",
  "list_workspace_files", "import_artifact", "publish_artifact", "memory_search", "memory_read",
  "memory_edit", "kb_search", "kb_read", "web_search", "fetch_content"]);
const stops = new Set(["stop", "toolUse", "length", "error", "aborted"]);

// Numbers only compare equal within this worker segment. Do not emit hashes,
// command lines, paths, content, provider errors or arbitrary extension names.
export function runProgress(runId, state, sink = console.info) {
  const segment = randomUUID();
  const ids = new Map();
  const pending = new Map();
  const versions = new Map();
  let turn = 0;
  let tree;
  function id(value) {
    const canonical = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
    const key = createHash("sha256").update(canonical).digest("hex");
    if (!ids.has(key) && ids.size < 4096) ids.set(key, ids.size + 1);
    return ids.get(key);
  }
  function emit(kind, fields) {
    sink(JSON.stringify({ event: "agentProgress", runId, segment, turn, kind, sandboxFailure: state.failure, final: state.final, ...fields }));
  }
  function observe(event) {
    const { type, toolName: name, toolCallId: call, args, message } = event;
    if (type === "message_end" && message.role === "assistant") {
      turn++;
      const { stopReason, usage } = message;
      emit("model", { stop: stops.has(stopReason) ? stopReason : "other",
        tokens: Number.isSafeInteger(usage?.totalTokens) ? usage.totalTokens : undefined });
    }
    if (type === "tool_execution_start") {
      const info = { tool: names.has(name) ? name : "other", action: id(["action", name, args]),
        skipped: Boolean(state.failure) };
      if (["read", "write", "edit"].includes(name) && typeof args?.name === "string") {
        info.target = id(["target", args.name.replace(/^\/work\//, "")]);
        if (name === "read" && args.check === true) info.check = true;
        if (name === "write") info.version = id(["file", args.content]);
        if (name === "edit") info.replaced = args.oldText !== args.newText;
      }
      pending.set(call, info);
    }
    if (type !== "tool_execution_end") return;
    const info = pending.get(call);
    pending.delete(call);
    if (!info) return;
    const content = event.result?.content ?? [];
    const outcome = info.skipped ? "skipped" : state.signal.aborted ? "interrupted" :
      state.failure ? "unavailable" : event.isError ? "error" : "ok";
    const result = { ...info, outcome, result: id(["result", Boolean(event.isError), content]),
      bytes: Buffer.byteLength(JSON.stringify(content)), ms: Number.isFinite(event.durationMs) ? Math.round(event.durationMs) : undefined };
    if (name === "read" && outcome === "ok") {
      if (!info.check) result.version = id(["file", content[0]?.text]);
      else {
        // A check returns metadata. Never use it as a version of the file.
        let check;
        try { check = JSON.parse(content[0]?.text); } catch { /* older worker */ }
        if (["missing", "empty", "present", "parsed", "invalid", "unchecked"].includes(check?.status)) {
          result.delivery = check.status;
          if (typeof check.changed === "boolean") result.changed = check.changed;
        }
      }
    }
    if (outcome === "ok" && info.target && result.version) {
      const previous = versions.get(info.target);
      if (previous) result.changed = previous !== result.version;
      versions.set(info.target, result.version);
    }
    if (outcome !== "ok") {
      delete result.version;
      delete result.replaced;
    }
    if (name === "bash" && !event.isError && !info.skipped) {
      let value;
      try { value = JSON.parse(content[0].text); } catch { /* No structured exit status. */ }
      if (!value) return emit("tool", result);
      if (Number.isInteger(value.exitCode)) result.exit = value.exitCode;
      result.truncated = Boolean(value.stdout?.truncated || value.stderr?.truncated);
      if (state.failure === "commandTimeout") result.outcome = "timeout";
      else if (outcome === "ok" && result.exit !== undefined && result.exit !== 0) result.outcome = "nonzero";
    }
    emit("tool", result);
  }
  // Diagnostics must never decide whether to execute a tool or finish a run.
  function safe(fn) {
    return (...args) => { try { fn(...args); } catch { /* best effort */ } };
  }
  return {
    observe: safe(observe),
    // Reuse the pre-Bash approval snapshot, without another sandbox round trip.
    snapshot: safe(version => {
      const current = id(["tree", version]);
      if (current !== undefined) emit("beforeBash", { tree: current, changed: tree === undefined ? undefined : tree !== current });
      tree = current;
    }),
    finish: safe(outcome => {
      for (const { tool, action, target } of pending.values()) emit("tool", { tool, action, target, outcome: "interrupted" });
      emit("end", { outcome });
    }),
  };
}
