// Preload on every model-calling process of a local experiment using node --import.
// Reserve before dispatch, including failures and requests whose result is unknown.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelProfile } from "../../src/agent-runtime/pi-session.js";

const experiment = process.env.W7_EXPERIMENT;
const limit = Number(process.env.EVAL_MAX_REQUESTS);
if (!/^[a-zA-Z0-9_-]{1,64}$/.test(experiment ?? "") || !Number.isSafeInteger(limit) || limit < 1)
  throw Error("Set W7_EXPERIMENT and EVAL_MAX_REQUESTS");
const dir = join(".w7-runs", experiment, "requests");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const cap = join(dir, "limit");
try {
  writeFileSync(cap, String(limit), { flag: "wx", mode: 0o600 });
} catch (e) {
  if (e.code !== "EEXIST" || readFileSync(cap, "utf8") !== String(limit)) throw e;
}
const stop = join(dir, "stop");
const endpoints = ["glm", "deepseek"].map((name) => modelProfile(name).baseUrl + "/chat/completions");
const original = globalThis.fetch;
let next = 1;
function reserve(host) {
  while (next <= limit) {
    if (existsSync(stop)) throw Error("Experiment stopped");
    let file;
    try {
      file = openSync(join(dir, String(next++)), "wx", 0o600);
    } catch (e) {
      if (e.code === "EEXIST") continue;
      throw e;
    }
    try {
      writeFileSync(file, host);
    } finally {
      closeSync(file);
    }
    return;
  }
  throw Error("Experiment request limit reached");
}

globalThis.fetch = async (input, options) => {
  const url = new URL(input.url ?? input);
  if (url.hostname === "127.0.0.1") return original(input, { ...options, redirect: "error" });
  if (!endpoints.includes(url.href)) throw Error("Evaluation endpoint mismatch");
  reserve(url.hostname);
  let response;
  try {
    response = await original(input, { ...options, redirect: "error" });
  } catch (error) {
    // The provider may already have accepted the request. Do not spend a new slot.
    writeFileSync(stop, "unknown", { mode: 0o600 });
    throw error;
  }
  if (!response.ok) {
    const error = await response
      .clone()
      .json()
      .catch(() => null);
    if (
      [401, 402, 403, 429].includes(response.status) ||
      /quota|budget|balance|余额|额度|限额/i.test(JSON.stringify(error))
    )
      writeFileSync(stop, String(response.status), { mode: 0o600 });
  }
  return response;
};
