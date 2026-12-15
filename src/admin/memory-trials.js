import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";
import { checkedId } from "./operations.js";

export async function memoryTrials({ token }) {
  const { rows } = await database().query("SELECT trial FROM workbench_admin.memory_trials($1) trial", [token]);
  return rows.map(row => row.trial);
}

export async function memoryTrialDiagnostics({ token }, workspace) {
  const { rows: [{ snapshot }] } = await database().query(
    "SELECT workbench_admin.memory_trial_diagnostics($1,$2,$3,$4) snapshot",
    [token, checkedId(workspace), process.env.MEMORY_ISOLATED_MODELS === "1",
      process.env.MEMORY_SEMANTIC === "1" && process.env.MEMORY_EXPAND_BATCH === "1"]);
  if (!snapshot) throw new RequestError("trialUnavailable", 404);
  return snapshot;
}

export async function requestMemoryTrial({ token }, input) {
  const { workspace, project, idle, account, scope } = input ?? {};
  for (const [value, max] of [[idle, 1800], [account, 21600], [scope, 43200]]) {
    if (!Number.isInteger(value) || value < 0 || value > max) throw new RequestError("invalidWait", 400);
  }
  const { rows: [{ ticket }] } = await database().query(
    "SELECT workbench_admin.memory_trial($1,$2,$3,$4,$5,$6) ticket",
    [token, checkedId(workspace), project === null ? null : checkedId(project), idle, account, scope]);
  if (!ticket) throw new RequestError("trialUnavailable", 409);
  return { ticket };
}
