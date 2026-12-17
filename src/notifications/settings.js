import { database, transaction } from "../database/client.js";
import { RequestError } from "../workbench/request.js";

export async function notificationSettings(workspace) {
  const client = database();
  const [preferences, telegram, history] = await Promise.all([
    client.query(`
      SELECT coalesce(p.approvals,true) AS approvals, coalesce(p.failures,true) AS failures,
        coalesce(p.completions,false) AS completions, workbench_scope.notification_connected() AS connected
      FROM (SELECT $1::uuid AS workspace_id) w LEFT JOIN p5_notification_settings p ON p.workspace_id=w.workspace_id AND p.channel='feishu'
    `, [workspace]),
    client.query(`
      SELECT coalesce(p.approvals,false) AS approvals, coalesce(p.failures,false) AS failures,
        coalesce(p.completions,false) AS completions, workbench_scope.telegram_destination() AS revision
      FROM (SELECT $1::uuid AS workspace_id) w LEFT JOIN p5_notification_settings p
        ON p.workspace_id=w.workspace_id AND p.channel='telegram'
    `, [workspace]),
    client.query(`
      SELECT n.id,n.kind,n.run_id,n.channel,n.event_id,n.event_type,n.status,n.attempts,
        n.created_at,n.next_attempt_at,n.finished_at,n.result_code, coalesce((
          SELECT jsonb_agg(jsonb_build_object('attempt',a.attempt,'status',a.status,'code',a.result_code,
            'startedAt',a.started_at,'finishedAt',a.finished_at) ORDER BY a.attempt)
          FROM p5_notification_attempts a WHERE a.notification_id=n.id AND a.workspace_id=n.workspace_id
        ), '[]'::jsonb) AS deliveries
      FROM p5_notifications n WHERE n.workspace_id=$1 ORDER BY n.created_at DESC,n.id DESC LIMIT 100
    `, [workspace]),
  ]);
  return { preferences: preferences.rows[0], telegram: telegram.rows[0], notifications: history.rows };
}

export async function saveNotificationSettings(workspace, input) {
  const { approvals, failures, completions, channel = "feishu" } = input ?? {};
  if (!["feishu", "telegram"].includes(channel) || ![approvals, failures, completions].every((value) => typeof value === "boolean")) {
    throw new RequestError("invalidNotificationSettings", 400);
  }
  await transaction(database(), async (client) => {
    if (channel === "telegram") {
      // Serialize against target rotation so a stale form cannot subscribe a new recipient.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,421805))", [workspace]);
      const { rows: [row] } = await client.query("SELECT workbench_scope.telegram_destination() AS revision");
      if (!row.revision || row.revision !== input.revision) throw new RequestError("destinationUnavailable", 409);
    }
    await client.query(`
      INSERT INTO p5_notification_settings(workspace_id,channel,approvals,failures,completions) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (workspace_id,channel) DO UPDATE SET approvals=excluded.approvals,
        failures=excluded.failures,completions=excluded.completions
    `, [workspace, channel, approvals, failures, completions]);
  });
  return { approvals, failures, completions };
}

export async function notificationTarget(workspace, id) {
  const { rows: [target] } = await database().query(`
    SELECT kind,run_id AS "runId",chat_id AS "chatId",execution_id AS "executionId",
      event_type AS "eventType",approval_id AS "approvalId"
    FROM p5_notifications WHERE workspace_id=$1 AND id=$2`, [workspace, id]);
  if (!target) throw new RequestError("notFound", 404);
  return target;
}
