import manifest from "../../package.json" with { type: "json" };
import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";
import { offlineReport } from "./offline-evaluation.js";

export async function startEvaluation({ token }, input) {
  if (
    !input ||
    Object.keys(input).length !== 2 ||
    !["memory", "knowledge"].includes(input.suite) ||
    typeof input.key !== "string" ||
    !/^[0-9a-f]{32}$/.test(input.key)
  )
    throw new RequestError("invalidEvaluation", 400);
  const report = await offlineReport(input.suite, "v" + manifest.version);
  try {
    const { rows } = await database().query("SELECT workbench_admin.archive_offline($1,$2,$3) AS id", [
      token,
      input.key,
      report,
    ]);
    return { id: rows[0].id, mode: "mock" };
  } catch (error) {
    if (error.code === "23505") throw new RequestError("evaluationConflict", 409);
    throw error;
  }
}
