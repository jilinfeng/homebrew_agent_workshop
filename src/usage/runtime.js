import { payloadTrace, knowledgeTrace, failureReason } from "./context-trace.js";
import { measureMemory } from "./memory.js";
import { observeConnector } from "../admin/connector-observations.js";
import { recordResourceDenial, storageAndSandboxErrors } from "../resources/limits.js";
import { createHash, randomUUID } from "node:crypto";
import { lazyStream } from "@earendil-works/pi-ai";
import { transaction } from "../database/client.js";
import { RequestError } from "../workbench/request.js";

export function usageOperation(...parts) {
  const value = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

export function toolOperation(manager, name, callId) {
  const turn = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  return usageOperation(turn?.id, name, callId);
}

export function recoverRunUsage(client, kind, runId) {
  return client.query("SELECT workbench_scope.recover_usage($1,$2)", [kind, runId]);
}

export function tokenEstimate(value, model) {
  let imageTokens = 0;
  const metadata = JSON.stringify(value, (_key, item) => {
    if (item?.type !== "image" || typeof item.data !== "string" || typeof item.mimeType !== "string") return item;
    // DeepSeek Flash bills at most 1024 tokens per image, independent of Base64 size.
    if (model.input.includes("image")) imageTokens += 1024;
    return { type: item.type, mimeType: item.mimeType };
  });
  return Buffer.byteLength(metadata, "utf8") + imageTokens;
}

export function createUsageMeter(client, kind, run) {
  let blocked;
  let description = {}, compression, beforeCount, lastTicket;
  async function flushCompression() {
    if (!lastTicket || !compression) return;
    const data = compression;
    compression = undefined;
    await record(lastTicket, data);
  }
  function roleCounts(messages) {
    const counts = { user: 0, assistant: 0, toolResult: 0, total: messages.length };
    for (const message of messages) {
      if (["user","assistant","toolResult"].includes(message.role)) counts[message.role]++;
    }
    return counts;
  }
  function compaction(event, session) {
    if (event.type === "compaction_start") {
      beforeCount = roleCounts(session.messages);
      compression = { compression: event.reason, compressionState: "started" };
    }
    if (event.type === "compaction_end") {
      const after = roleCounts(session.messages);
      const reduction = role => beforeCount && Math.max(0, beforeCount[role] - after[role]);
      compression = { compression: event.reason,
        compressionState: event.result ? "completed" : event.aborted ? "aborted" : "failed",
        beforeTokens: event.result?.tokensBefore,
        summaryBytes: Buffer.byteLength(event.result?.summary ?? ""),
        afterTokens: event.result?.estimatedTokensAfter,
        reducedUsers: reduction("user"), reducedTools: reduction("toolResult"),
        reducedAnswers: reduction("assistant"), discardedMessages: reduction("total") };
      beforeCount = undefined;
    }
  }
  async function record(ticket, trace, began) {
    try {
      const data = began == null ? trace : { ...trace, elapsed: Math.round(performance.now() - began) };
      await client.query("SELECT workbench_scope.record_context($1,$2)", [ticket.id, data]);
    } catch {
      // A diagnostic failure must not cause a second settlement or provider retry.
      console.warn("Context diagnostics unavailable");
    }
  }

  function check() {
    if (blocked) throw blocked;
  }

  async function reserve(metric, operation, name, estimated = 0, maxOutput = 0) {
    check();
    try {
      const { rows: [{ reservation }] } = await client.query("SELECT workbench_scope.reserve_usage($1,$2,$3,$4,$5,$6,$7,$8) AS reservation",
        [kind, run.id, operation, metric, run.script_id ? null : run.model, name, estimated, maxOutput]);
      if (reservation.error) throw new RequestError(reservation.error, reservation.error.endsWith("Exceeded") ? 429 : 409);
      return reservation;
    } catch (error) {
      blocked ||= error instanceof RequestError ? error : new RequestError("usageUnavailable", 503);
      throw blocked;
    }
  }

  async function start(connection, ticket) {
    check();
    const { rows: [{ started }] } = await connection.query("SELECT workbench_scope.start_usage($1,$2,$3) AS started", [ticket.id, kind, run.id]);
    if (!started) throw new RequestError("stopped", 409);
  }

  async function settle(ticket, outcome, observed = null, estimated = null, memory) {
    try {
      if (memory) {
        await client.query("SELECT workbench_scope.settle_with_memory($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [ticket.id, observed, estimated, outcome, ...memory]);
        return;
      }
      await client.query("SELECT workbench_scope.settle_usage($1,$2,$3,$4)", [ticket.id, observed, estimated, outcome]);
    } catch {
      blocked ||= new RequestError("usageUnavailable", 503);
      throw blocked;
    }
  }

  async function tool(name, operation, execute, { beforeStart, signal } = {}) {
    signal?.throwIfAborted();
    if (run.kb_state && (["web_search","fetch_content","tool_search","memory_edit"].includes(name) ||
        name.startsWith("context7") || name.startsWith("mcp_"))) throw new RequestError("toolDisabled",403);
    const ticket = await reserve("tool", operation, name);
    const began = performance.now();
    let failure, outcome = "failed";
    try {
      signal?.throwIfAborted();
      if (beforeStart) await transaction(client, async (connection) => {
        await beforeStart(connection);
        await start(connection, ticket);
      });
      else await start(client, ticket);
      const result = await execute();
      if (!result?.isError) outcome = "completed";
      return result;
    } catch (error) {
      failure = failureReason(error, signal);
      if (storageAndSandboxErrors.includes(error.message)) await recordResourceDenial(client, kind, run.id, error.message);
      throw error;
    } finally {
      await settle(ticket, outcome);
      await record(ticket, { stage: "tool", failure: outcome === "failed" ? failure ?? "failed" : undefined }, began);
    }
  }

  function wrapTool(definition, manager) {
    return { ...definition, execute(callId, args, signal, ...rest) {
      return tool(definition.name, toolOperation(manager(), definition.name, callId),
        () => definition.execute(callId, args, signal, ...rest), { signal });
    } };
  }

  function modelStream(stream, model, context, options, authorize, prepareContext) {
    return lazyStream(model, async () => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      await flushCompression();
      let memory, injected, hint;
      const trace = { ...description, ...knowledgeTrace(run.kb_state), ...compression, stage: "prepared",
        window: model.contextWindow };
      if (!prepareContext && description.memory === "enabled") trace.memory = "recovery";
      if (prepareContext) context = await prepareContext(context, model, (prompt, guidance, prepared = context, stats) => {
        injected = prompt;
        hint = guidance;
        Object.assign(trace, stats);
        memory = measureMemory(prepared, prompt, guidance);
      });
      const inputEstimate = tokenEstimate(context, model);
      const ticket = await reserve("model", randomUUID(), null, inputEstimate, options?.maxTokens ?? model.maxTokens);
      return (async function* () {
        const began = performance.now();
        lastTicket = ticket;
        compression = undefined;
        trace.outputLimit = ticket.maxTokens;
        let terminal = false;
        let started = false;
        try {
          const source = stream(model, context, {
            ...options,
            maxTokens: ticket.maxTokens,
            async onPayload(payload, providerModel) {
              const final = await options?.onPayload?.(payload, providerModel) ?? payload;
              try {
                Object.assign(trace, payloadTrace(final, injected, hint));
              } catch { console.warn("Context counters unavailable"); }
              return final;
            },
            async transformHeaders(headers) {
              const transformed = await options?.transformHeaders?.(headers) ?? headers;
              await authorize?.();
              signal?.throwIfAborted();
              if (!started) await start(client, ticket);
              started = true;
              trace.stage = "sent";
              return transformed;
            },
          });
          for await (const event of source) {
            if (event.type === "done" || event.type === "error") {
              const message = event.type === "done" ? event.message : event.error;
              const count = message.usage?.totalTokens;
              const observed = Number.isSafeInteger(count) && count > 0 ? count : null;
              const estimated = observed === null && event.type === "done" ? inputEstimate + tokenEstimate(message.content, model) : null;
              await settle(ticket, event.type === "done" ? "completed" : started ? "unknown" : "failed", observed, estimated, memory);
              terminal = true;
              if (observed !== null) {
                trace.input = message.usage.input;
                trace.cached = (message.usage.cacheRead ?? 0) + (message.usage.cacheWrite ?? 0);
                trace.output = message.usage.output;
              }
              if (event.type === "error") trace.failure = failureReason(message, signal);
              await record(ticket, trace, began);
              if (started && !signal?.aborted) await observeConnector(client, run.model, event.type === "done");
            }
            yield event;
          }
        } catch (error) {
          trace.failure = failureReason(error, signal);
          throw error;
        } finally {
          if (!terminal) {
            await settle(ticket, started ? "unknown" : "failed", null, null, memory);
            trace.failure ??= signal?.aborted ? "aborted" : "failed";
            await record(ticket, trace, began);
          }
        }
      })();
    }, undefined, options?.signal);
  }

  return { tool, wrapTool, modelStream, check, compaction, flushCompression, describe(value) { description = value; }, get failure() { return blocked; } };
}
