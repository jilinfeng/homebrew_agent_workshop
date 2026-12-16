// No provider transport or credentials in the rehearsal runner.
export async function claimEvaluation(db) {
  const { rows } = await db.query("SELECT workbench_scope.claim_evaluation() AS task");
  return rows[0].task;
}

export async function step(db, task, action, item = null, slot = null, input = null, output = null) {
  const { rows } = await db.query("SELECT workbench_scope.evaluation_step($1,$2,$3,$4,$5,$6,$7) AS state", [
    task.id,
    task.lease,
    action,
    item,
    slot,
    input,
    output,
  ]);
  return rows[0].state;
}

export async function simulateNext(db) {
  const task = await claimEvaluation(db);
  if (!task) return null;
  if (task.plan.mode !== "simulation") throw Error("Unsupported evaluation mode");
  let state;
  for (const item of task.plan.items) {
    // Synthetic units exercise both admission and release of unused reservations.
    state = await step(db, task, "reserve", item, item, 100, 20);
    if (state !== "reserved") break;
    state = await step(db, task, "settle", item, item, 80, 10);
    if (state !== "settled") break;
    state = await step(db, task, "finish", item);
    if (state !== "running") break;
  }
  return { id: task.id, state };
}
