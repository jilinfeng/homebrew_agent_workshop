import { rawDatabase } from "../../src/database/client.js";
import { simulateNext } from "../../src/admin/evaluation-runner.js";

const db = rawDatabase();
try {
  const { rows } = await db.query("SELECT current_user AS role");
  if (rows[0].role !== "workbench_worker") throw Error("Use the worker database role");
  console.log((await simulateNext(db)) ?? "No queued simulation");
} finally {
  await db.end();
}
