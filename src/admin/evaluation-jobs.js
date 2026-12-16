import { agentIds } from "./agent-suite.js";
import catalog from "./evaluation-catalog.json" with { type: "json" };
import manifest from "../../package.json" with { type: "json" };
import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";
import { checkedId } from "./operations.js";

function check(ok) {
  if (!ok) throw new RequestError("invalidEvaluationJob", 400);
}

function fields(input, allowed) {
  check(
    input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).every((k) => allowed.includes(k)),
  );
}

// Shared plan validation. Only createEvaluationJob can promote an explicitly confirmed request to live.
export function simulationPlan(input) {
  fields(input, ["mode", "suite", "key", "questions", "budget", "baseline"]);
  check(input.mode === "simulation" && typeof input.key === "string" && /^[a-f0-9]{32}$/.test(input.key));
  check(typeof input.suite === "string" && Object.hasOwn(catalog, input.suite));
  const memory = input.suite === "memory";
  const ids =
    input.suite === "agent"
      ? agentIds
      : Array.from({ length: memory ? 12 : 40 }, (_, i) => String(i + 1).padStart(2, "0"));
  const questions = input.questions === undefined ? ids : input.questions;
  check(
    Array.isArray(questions) &&
      questions.length &&
      questions.length <= ids.length &&
      new Set(questions).size === questions.length &&
      questions.every((id) => ids.includes(id)),
  );
  const limits = ["requests", "input", "output"];
  fields(input.budget, limits);
  for (const k of limits)
    check(Number.isSafeInteger(input.budget[k]) && input.budget[k] > 0 && input.budget[k] <= 2147483647);
  const selected = ids.filter((id) => questions.includes(id));
  return {
    ...catalog[input.suite],
    mode: "simulation",
    version: "v" + manifest.version,
    items: memory ? selected.flatMap((id) => [id + "-basic", id + "-semantic"]) : selected,
    budget: input.budget,
    baseline: input.baseline == null ? null : checkedId(input.baseline),
  };
}

async function query({ token }, action, id = null, key = null, plan = null) {
  const { rows } = await database().query("SELECT workbench_admin.evaluation_jobs($1,$2,$3,$4,$5) AS result", [
    token,
    action,
    id,
    key,
    plan,
  ]);
  const result = rows[0].result;
  if (result === null)
    throw new RequestError(
      action === "create" ? "evaluationConflict" : "evaluationNotFound",
      action === "create" ? 409 : 404,
    );
  return result;
}
export function createEvaluationJob(session, input) {
  let plan;
  if (input?.mode === "live") {
    const { confirmed, ...rest } = input;
    check(confirmed === true);
    plan = {
      ...simulationPlan({ ...rest, mode: "simulation" }),
      mode: "live",
      confirmed: true,
    };
  } else plan = simulationPlan(input);
  return query(session, "create", null, input.key, plan);
}
export function evaluationJobs(session, id) {
  return query(session, "get", id === undefined ? null : checkedId(id));
}
export function stopEvaluationJob(session, id) {
  return query(session, "stop", checkedId(id));
}
