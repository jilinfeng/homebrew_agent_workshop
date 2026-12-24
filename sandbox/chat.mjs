import { deliveryChecker } from "./delivery-check.mjs";
import { spawn, spawnSync } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { link, lstat, mkdir, open, readdir, readlink, rename, statfs, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const directory = "/work";
const maxFile = 256 * 1024;
const maxOffice = 1024 * 1024;

async function checkOffice(bytes, format) {
  if (!bytes.length || bytes.length > maxOffice) throw new Error("Expected an office file up to 1 MiB");
  // Word and PDF snapshots are parsed by the isolated W7 service in the Worker flow.
  if (format !== "xlsx") return;
  // The outer seccomp policy blocks shutdown(2), so a spawnSync input pipe
  // cannot reliably deliver EOF. Pass an unlinked snapshot at offset zero.
  const path = join("/tmp", randomUUID());
  const file = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
      if (!bytesWritten) throw new Error("Could not stage XLSX for validation");
      offset += bytesWritten;
    }
    const result = spawnSync("/usr/bin/python3", ["-IB", "/opt/workbench/check-xlsx.py"], {
      timeout: 10000, killSignal: "SIGKILL", stdio: [file.fd, "ignore", "ignore"],
    });
    if (result.error || result.signal) throw new Error("XLSX validation could not complete");
    if (result.status !== 0) throw new Error("Invalid or unsupported XLSX workbook");
  } finally {
    await file.close();
  }
}

const maxRead = 64 * 1024;
const maxOutput = 16 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function pathFor(name, create = false, memory = false) {
  if (typeof name !== "string" || name.length > 512) throw new Error("Invalid sandbox path");
  let root = directory;
  if (name.startsWith("/")) {
    const [, mount, ...relative] = name.split("/");
    if (!["work", "output", "tmp"].includes(mount) && !(memory && mount === "memory")) throw new Error("Invalid sandbox path");
    root = "/" + mount;
    name = relative.join("/");
  }
  const parts = name.split("/");
  const valid = /^(?!\.{1,2}$)(?!\.git$)[\p{L}\p{N}_. -]{1,120}$/iu;
  if (parts.length > 24 || parts.some((part) => !valid.test(part))) throw new Error("Invalid sandbox path");
  const leaf = parts.pop();
  for (const part of parts) {
    root = join(root, part);
    if (create) await mkdir(root, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(root)).isDirectory()) throw new Error("Parent is not a directory");
  }
  return join(root, leaf);
}

async function read(name, limit, memory = false, format) {
  const handle = await open(await pathFor(name, false, memory), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (format && info.size > limit) throw new Error("Expected an office file up to 1 MiB");
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error("File is not a supported text file");
    const bytes = Buffer.alloc(limit + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (format) {
      const snapshot = bytes.subarray(0, count);
      await checkOffice(snapshot, format);
      return snapshot.toString("base64");
    }
    if (count > limit || bytes.subarray(0, count).includes(0)) throw new Error("File is not a supported text file");
    return decoder.decode(bytes.subarray(0, count));
  } finally {
    await handle.close();
  }
}

async function write(name, content, createOnly = false, format) {
  if (format) {
    content = Buffer.from(content, "base64");
    await checkOffice(content, format);
  } else if (typeof content !== "string" || Buffer.byteLength(content) > maxFile || content.includes("\0")) {
    throw new Error("Expected UTF-8 text up to 256 KiB");
  }
  const target = await pathFor(name, true);
  const current = await lstat(target).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (current && (!current.isFile() || current.nlink !== 1)) throw new Error("File is not a supported text file");
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    // Publish only complete files. link also rejects a concurrently created target.
    if (createOnly) await link(temporary, target);
    else await rename(temporary, target);
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function bash(command, timeoutMs = 30000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error("Invalid command timeout");
  if (typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > 8192 || command.includes("\0")) {
    throw new Error("Expected a Bash command up to 8 KiB");
  }
  const child = spawn("/bin/bash", ["--noprofile", "--norc", "-c", command], {
    cwd: directory,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: directory, LANG: "C.UTF-8" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    const output = {};
    for (const stream of ["stdout", "stderr"]) {
      const chunks = [];
      let bytes = 0;
      let truncated = false;
      output[stream] = () => ({ text: Buffer.concat(chunks).toString("utf8"), truncated });
      child[stream].on("data", (chunk) => {
        const available = maxOutput - bytes;
        if (available > 0) chunks.push(chunk.subarray(0, available));
        bytes += Math.min(available, chunk.length);
        truncated ||= chunk.length > available;
      });
    }
    const result = (exitCode, timedOut) => ({ exitCode, timedOut, stdout: output.stdout(), stderr: output.stderr() });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      resolve(result(null, true));
    }, timeoutMs);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve(result(code, false)); });
  });
}

async function inspect(name) {
  try { return await read(name, maxFile); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// A command can touch unnamed files. Compare the work tree as well as the command.
async function workFingerprint() {
  const hash = createHash("sha256");
  let count = 0;
  async function visit(dir) {
    const entries = (await readdir(dir)).sort();
    for (const entry of entries) {
      if (++count > 25000) throw new Error("Too many files to review the command");
      const path = join(dir, entry);
      const info = await lstat(path, { bigint: true });
      hash.update(JSON.stringify([path, String(info.mode), info.isDirectory() ? null : String(info.size)]));
      if (info.isDirectory()) await visit(path);
      else if (info.isSymbolicLink()) hash.update(JSON.stringify(await readlink(path)));
      else if (info.isFile()) {
        for await (const bytes of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })) {
          hash.update(bytes);
        }
      }
    }
  }
  for (const path of [directory, "/tmp", "/output"]) await visit(path);
  return hash.digest("hex");
}

const checkDelivery = deliveryChecker();

async function execute({ operation, format, check, name, content, oldText, newText, command, expected, timeoutMs }) {
  const binary = ["xlsx", "docx", "pdf"].includes(format) ? format : undefined;
  switch (operation) {
    case "inspect": return { content: await inspect(name) };
    case "fingerprint": return { version: await workFingerprint() };
    case "read":
      if (check === true) return { check: await checkDelivery(() => pathFor(name)) };
      return { content: await read(name, maxRead, true) };
    case "export": return { content: binary ? await read(name, maxOffice, false, binary) : await read(name, maxFile) };
    case "import": await write(name, content, true, binary); return {};
    case "write":
      if (typeof expected === "string" && await inspect(name) !== expected) throw new Error("Approval target changed");
      await write(name, content, expected === null); return {};
    case "edit": {
      if (typeof oldText !== "string" || !oldText || typeof newText !== "string") throw new Error("Expected an exact replacement");
      const current = await read(name, maxFile);
      if (expected !== undefined && current !== expected) throw new Error("Approval target changed");
      const at = current.indexOf(oldText);
      if (at < 0 || current.indexOf(oldText, at + 1) >= 0) throw new Error("Expected exactly one matching occurrence");
      await write(name, current.slice(0, at) + newText + current.slice(at + oldText.length));
      return {};
    }
    case "bash":
      if (expected !== undefined && expected !== await workFingerprint()) throw new Error("Approval target changed");
      return bash(command, timeoutMs);
    default: throw new Error("Unknown sandbox operation");
  }
}

function reply(message) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(message) + "\n", (error) => error ? reject(error) : resolve());
  });
}

await reply({ status: "ready" });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const result = await execute(JSON.parse(line));
    if (!result.timedOut && result.exitCode && result.stderr?.text.includes("No space left on device")) {
      // A block write may fail with ENOSPC even when a few blocks remain.
      const { ffree } = await statfs("/tmp");
      await reply({ status: ffree === 0 ? "resourceSandboxInodesFull" : "resourceSandboxStorageFull" });
      continue;
    }
    await reply({ status: "ok", ...result });
    // Ending the namespace also terminates children that left their original process group.
    if (result.timedOut) process.exit(0);
  } catch (error) {
    if (["ENOSPC", "EDQUOT", "EAGAIN"].includes(error.code)) {
      const status = error.code === "EAGAIN" ? "resourcePidsFull" :
        (await statfs("/tmp")).ffree === 0 ? "resourceSandboxInodesFull" : "resourceSandboxStorageFull";
      await reply({ status });
      continue;
    }
    await reply({ status: "toolError", message: error.code === "ENOENT" ? "File does not exist" :
      error.code ? "Sandbox file operation failed" : error.message });
  }
}
