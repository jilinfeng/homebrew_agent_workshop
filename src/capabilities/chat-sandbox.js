import { transaction } from "../database/client.js";
import { lockStorage, workspaceStorage } from "../resources/storage.js";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Type from "typebox";
import { RequestError, uuid } from "../workbench/request.js";
import { artifactInputPath, findArtifactByName, getArtifact, readArtifact } from "../workbench/artifacts/artifacts.js";
import { stageChatFile, stagedChatFile } from "../workbench/artifacts/chat-staging.js";
import { documentIndex, inspectDocument, readBackSample, textParts } from "./document-text.js";
import { isDocument, isOffice, officeFormat } from "../workbench/office.js";
import { workspaceOffice, listFiles, saveWorkspaceFile, workspaceFileSnapshot } from "../workbench/workspaces/files.js";
import { waitForSandbox } from "./sandbox-readiness.js";

const protocol = 7;
const maxMessage = 2 * 1024 * 1024;
const name = Type.String({ minLength: 1, maxLength: 120 });
const path = Type.String({ minLength: 1, maxLength: 512 });
const content = Type.String({ maxLength: 256 * 1024 });
export const chatSandboxEnabled = () => process.env.P5_CHAT_SANDBOX !== "0";

async function message(path, limit = maxMessage) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error("Invalid sandbox response");
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error("Invalid sandbox response");
    return JSON.parse(bytes.subarray(0, size).toString("utf8"));
  } finally {
    await file.close();
  }
}

async function exchange(runId, operation, payload, signal, timeoutMs = 25000, checkWrite) {
  const spool = process.env.P3_SANDBOX_SPOOL;
  if (!spool || !uuid.test(runId)) throw new RequestError("chatSandboxUnavailable", 503);
  const token = `${runId.replaceAll("-", "")}.${randomUUID().replaceAll("-", "")}.json`;
  const request = join(spool, "chat-requests", token);
  const response = join(spool, "chat-responses", token);
  const temporary = request + ".tmp";
  const cancellation = request.replace(/\.json$/, ".cancel");
  const expiresAt = Date.now() + timeoutMs;
  const envelope = JSON.stringify({ protocol, expiresAt, operation, payload });
  if (Buffer.byteLength(envelope) > maxMessage) throw new RequestError("fileTooLarge", 400);
  try {
    signal?.throwIfAborted();
    await writeFile(temporary, envelope, { flag: "wx", mode: 0o600 });
    signal?.throwIfAborted();
    await rename(temporary, request);
    let nextCheck = Date.now() + 200;
    let cancelling = false;
    let notified = false;
    while (Date.now() < expiresAt) {
      if (!checkWrite) signal?.throwIfAborted();
      const data = await message(response).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (data) return data;
      if (checkWrite && !notified) {
        // Keep the request and transaction alive until the supervisor has
        // ruled out promotion or confirmed an already committed change.
        cancelling ||= signal.aborted || Date.now() >= payload.writeDeadline;
        if (!cancelling && Date.now() >= nextCheck) {
          cancelling = !await checkWrite().catch(() => false);
          nextCheck = Date.now() + 200;
        }
        if (cancelling) {
          notified = await writeFile(cancellation, "", { flag: "wx", mode: 0o600 })
            .then(() => true, (error) => error.code === "EEXIST");
        }
      }
      await delay(100, undefined, { signal: checkWrite ? undefined : signal });
    }
    throw new Error("Sandbox response expired");
  } catch {
    throw new RequestError("chatSandboxUnavailable", 503);
  } finally {
    // A request still on disk with no response can be picked up by the supervisor.
    const removed = await unlink(request).then(() => true, ({ code }) => code === "ENOENT");
    await unlink(temporary).catch(() => {});
    if (removed) {
      if (checkWrite) await unlink(cancellation).catch(() => {});
      await unlink(response).catch(() => {});
    }
  }
}

export async function closeChatSandbox(client, runId) {
  const { rows: [{ slot }] } = await client.query("SELECT workbench_scope.chat_sandbox_slot($1) AS slot", [runId]);
  if (slot === "none") return false;
  if (slot === "active" && (await exchange(runId, "close")).status !== "closed") {
    throw new RequestError("chatSandboxUnavailable", 503);
  }
  await client.query("SELECT workbench_scope.chat_sandbox_slot($1, true)", [runId]);
  return slot === "active";
}

export async function cleanupChatSandbox({ id, workspace_id: workspace }) {
  if ((await exchange(id, "cleanup", { workspace })).status !== "cleaned") {
    throw new RequestError("chatSandboxUnavailable", 503);
  }
}

export function chatSandboxTools({ run, client, signal, onQueue, onStop, prepareWork, memory, imported = new Map(), review = {},
  timeLeft, sandboxState = {}, progress }) {
  const workspace = run.workspace_id;
  let ready = false;
  function retire(reason) {
    if (sandboxState.failure) return;
    sandboxState.failure = reason;
    sandboxState.onRetire?.();
  }
  let tail = Promise.resolve();

  async function allowed(connection) {
    const { rows: [state] } = await connection.query(`
      SELECT status = 'running' AND NOT cancel_requested AS allowed
      FROM p1_runs WHERE id = $1`, [run.id]);
    return Boolean(state?.allowed);
  }

  async function authorize(connection = client) {
    signal.throwIfAborted();
    if (!await allowed(connection)) throw new RequestError("chatSandboxUnauthorized", 403);
  }

  async function start() {
    if (sandboxState.failure) throw new RequestError("chatSandboxUnavailable", 503);
    if (ready) return;
    const spool = process.env.P3_SANDBOX_SPOOL;
    if (!spool || !await waitForSandbox(async () => {
      const heartbeat = await message(join(spool, "ready.json"), 512).catch(() => null);
      return heartbeat?.chatProtocol === protocol && Number.isFinite(heartbeat.at) &&
        Math.abs(Date.now() - heartbeat.at) < 10000;
    }, signal)) {
      retire("unavailable");
      throw new RequestError("chatSandboxUnavailable", 503);
    }
    let queued = false;
    for (;;) {
      await authorize();
      const { rows: [{ slot }] } = await client.query("SELECT workbench_scope.reserve_chat_sandbox($1) AS slot", [run.id]);
      if (slot === "active") break;
      if (slot === "limited") {
        await onQueue("limited");
        throw new RequestError("chatSandboxQuotaExceeded", 429);
      }
      if (slot !== "queued") throw new RequestError("chatSandboxUnauthorized", 403);
      if (!queued) await onQueue("queued");
      queued = true;
      await delay(200, undefined, { signal });
    }
    try {
      await memory?.guard?.();
      const work = await prepareWork?.();
      const operation = run.approval || run.approval_resume ? "resume" : "start";
      const launch = async (storageBytes = null) => {
        const { concurrency, cpuMillis, memoryMiB, pids, tmpMiB, tmpInodes, bashSeconds } = run.limits;
        const scope = { workspace, memories: memory?.files, session: run.session_id,
          project: run.project_id, git: work?.git, storageBytes,
          limits: { concurrency, cpuMillis, memoryMiB, pids, tmpMiB, tmpInodes, bashSeconds, durationMs: Math.floor(timeLeft()) } };
        return (await exchange(run.id, operation, scope, signal, Math.min(25000, scope.limits.durationMs))).status;
      };
      const status = run.project_id
        ? await transaction(client, async (connection) => {
          const limit = await lockStorage(connection, workspace);
          return launch(limit == null ? null : Math.max(0, limit));
        })
        : await launch();
      if (status === "invalidWorkDirectory") throw new RequestError("workDirectoryMissing", 409);
      if (["resourceSandboxInodesFull", "resourceSandboxStorageFull", "resourceMemoryFull"].includes(status)) throw new RequestError(status, 429);
      if (status !== "ready") throw new Error("Sandbox failed to start");
      ready = true;
      if (queued) await onQueue("active");
    } catch (error) {
      retire("unavailable");
      if (error instanceof RequestError) throw error;
      throw new RequestError("chatSandboxUnavailable", 503);
    }
  }

  async function action(operation, args) {
    await authorize();
    await start();
    await authorize();
    const modifying = run.project_id && ["write", "edit", "import", "bash"].includes(operation);
    const send = (payload, checkWrite) => {
      const wait = operation === "bash" ? (run.limits.bashSeconds + 10) * 1000 : 25000;
      return exchange(run.id, operation, payload, signal, Math.min(wait, Math.floor(timeLeft()) + (checkWrite ? 1000 : 0)), checkWrite);
    };
    let result;
    try {
      result = modifying ? await transaction(client, async (connection) => {
        await authorize(connection);
        const limit = await lockStorage(connection, workspace);
        const storageAvailable = limit == null ? null : Math.max(0, limit - (await workspaceStorage(workspace)).bytes);
        await authorize(connection);
        // The regular poll queues behind this transaction. READ COMMITTED lets
        // us observe cancellation here without borrowing another pool connection.
        return send({ ...args, storageAvailable,
          writeDeadline: Date.now() + Math.floor(timeLeft()) }, async () => {
          if (await allowed(connection)) return true;
          onStop?.();
          return false;
        });
      }) : await send(args);
    } catch (error) {
      // The host may already have executed the command when the response was lost.
      retire("unavailable");
      if (error instanceof RequestError) throw error;
      throw new RequestError("chatSandboxUnavailable", 503);
    }
    if (result.status === "cancelled") {
      retire("cancelled");
      if (!signal.aborted) onStop?.();
      throw new RequestError(signal.reason === "timeout" ? "timeout" : "stopped", 409);
    }
    if (["workDirectoryChanged", "timeout", "resourceMemoryFull"].includes(result.status)) {
      retire(result.status);
      throw new RequestError(result.status, result.status === "workDirectoryChanged" ? 409 : 429);
    }
    if (["resourceStorageFull", "resourceSandboxInodesFull", "resourceSandboxStorageFull", "resourcePidsFull"].includes(result.status)) {
      throw new RequestError(result.status, 429);
    }
    if (result.status === "toolError") throw new Error(result.message);
    if (result.status !== "ok") {
      retire("unavailable");
      throw new RequestError("chatSandboxUnavailable", 503);
    }
    if (result.timedOut) retire("commandTimeout");
    return result;
  }

  review.start = start;
  review.inspect = (name) => action("inspect", { name }).then((result) => result.content);
  review.fingerprint = async () => {
    const { version } = await action("fingerprint", {});
    progress?.snapshot(version);
    return version;
  };
  review.export = (name) => action("export", { name }).then((result) => result.content);
  async function importFile({ path, format }, bytes) {
    const index = documentIndex({ path, format });
    const parsed = index && await inspectDocument(bytes, format, signal);
    const parts = parsed && textParts(parsed.blocks);
    const content = isOffice(format) ? bytes.toString("base64")
      : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    await action("import", { name: path, content, format });
    if (!index) return path;
    const files = [];
    for (const part of parts) {
      const name = join(dirname(index), String(files.length + 1) + ".jsonl");
      await action("import", { name, content: part });
      files.push(name);
    }
    const { coverage, issue } = parsed;
    await action("import", { name: index, content: JSON.stringify({ files, coverage, issue }) });
    return JSON.stringify({ path, index, coverage, issue });
  }
  review.importInput = async artifact => importFile(artifact, await readArtifact(artifact));

  function tool(toolName, description, properties, execute) {
    return {
      name: toolName, label: toolName, description,
      parameters: Type.Object(properties, { additionalProperties: false }),
      execute(callId, args) {
        const pending = tail.then(async () => {
          await authorize();
          const result = await execute(args, callId);
          return { content: [{ type: "text", text: result }] };
        });
        tail = pending.catch(() => {});
        return pending;
      },
    };
  }

  const checks = run.project_id && process.env.AGENT_PROJECT_DELIVERY === "1";
  const description = "Read UTF-8 text from a relative workspace path, /tmp, /output or read-only /memory when mounted.";
  return [
    tool("read", description + (checks
      ? " For output files use check=true to get presence, byte changes since last check and JSON/JSONL syntax up to 256 KiB without contents. Verify behavior separately."
      : ""), checks ? { name: path, check: Type.Optional(Type.Boolean()) } : { name: path },
      async ({ name, check }) => {
        if (!checks || check !== true) return (await action("read", { name })).content;
        const result = await action("read", { name, check: true });
        if (!result.check) throw new Error("Delivery checks unavailable on this runner");
        return JSON.stringify(result.check);
      }),
    tool("write", "Write UTF-8 text in /work, /tmp or /output. Project working files in /work persist across turns.",
      { name: path, content }, async (args) => { await action("write", { ...args, expected: review.expected }); return args.name; }),
    tool("edit", "Replace exactly one occurrence of text in this chat run's file.", { name: path, oldText: content, newText: content },
      async (args) => { await action("edit", { ...args, expected: review.expected }); return args.name; }),
    tool("bash", "Execute Bash offline. Available: Python 3 (standard library), Node.js, Git, jq, rg, file, tree, sqlite3, zip, unzip, xz and tar. Output is bounded.",
      { command: Type.String({ minLength: 1, maxLength: 8192 }) }, async (args) => {
        const { stdout, stderr, exitCode, timedOut } = await action("bash", { ...args, expected: review.expected });
        return JSON.stringify({ stdout, stderr, exitCode, timedOut });
      }),
    tool("list_workspace_files", "List text, XLSX, DOCX and PDF files available for explicit import.", {}, async () => JSON.stringify(await listFiles(workspace, { office: true }))),
    tool("import_workspace_file", "Copy a workspace file by exact name. Office limit 1 MiB. For DOCX/PDF read the returned index and its JSONL files. For XLSX, use the returned path with bash and Python openpyxl. Reopen and verify totals before publishing. Never assume missing formula values are zero.", { name }, async (args) => {
      if (officeFormat(args.name)) {
        const bytes = await workspaceOffice(workspace, args.name);
        const name = "/tmp/workspace-inputs/" + args.name;
        return importFile({ path: name, format: officeFormat(args.name) }, bytes);
      }
      const { content, version } = await workspaceFileSnapshot(workspace, args.name);
      await action("import", { name: args.name, content });
      imported.set(args.name, version);
      return args.name;
    }),
    tool("import_artifact", "Open an earlier published artifact by its exact filename (name). For DOCX/PDF, read the returned index and its JSONL files. For XLSX use bash with Python openpyxl on the returned path. Uses the newest match in the current project, then the newest unassigned workspace match. Returns the local path to read. If id is known, selects that specific artifact and name is an optional destination for the copy.",
      { id: Type.Optional(Type.String({ pattern: uuid.source })), name: Type.Optional(name) }, async ({ id, name }) => {
        const artifact = id ? await getArtifact(workspace, id, client) : await findArtifactByName(workspace, run.project_id, name, client);
        if (artifact.project_id && artifact.project_id !== run.project_id) {
          throw new RequestError("notFound", 404);
        }
        const destination = (id && name) || artifactInputPath(artifact);
        return review.importInput({ ...artifact, path: destination });
      }),
    tool("save_workspace_file", "Request approval to save a run file in the workspace. Use only when the user explicitly asks to save it there. Import an existing workspace file before updating it.",
      { path, name }, async ({ path, name }) => {
        const { content } = await action("export", { name: path });
        if (review.expectedContent !== undefined && content !== review.expectedContent) throw new RequestError("approvalChanged", 409);
        const version = await saveWorkspaceFile(workspace, name, content, {
          expectedVersion: imported.get(name) ?? null, client, authorize,
        });
        imported.set(name, version);
        return name;
      }),
    tool("publish_artifact", "Attach a complete sandbox file by path and download name. Office files (.xlsx, .docx, .pdf) up to 1 MiB. DOCX/PDF must have readable text. Returns coverage and a limited text sample for verification. Check values against the request.",
      { path, name }, async ({ path, name }, callId) => {
        const previous = await stagedChatFile(client, run.id, callId);
        if (previous) return `${previous.name} is staged for download. Artifact ID: ${previous.id}.`;
        const format = officeFormat(name);
        const { content } = await action("export", { name: path, format });
        let summary = "";
        if (isDocument(format)) {
          const { blocks, coverage, issue } = await inspectDocument(Buffer.from(content, "base64"), format, signal);
          summary = " Read-back: " + JSON.stringify({ coverage, issue, ...readBackSample(blocks) });
        }
        const sourcePath = path.startsWith("/work/") ? path.slice(6) : path;
        const { id } = await stageChatFile(client, run, callId, { name, content, sourcePath }, authorize);
        return `${name} is staged for download. Artifact ID: ${id}.` + summary;
      }),
  ];
}
