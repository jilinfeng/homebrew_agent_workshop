import { setTimeout as delay } from "node:timers/promises";
import { database, withDatabaseScope } from "../database/client.js";
import { workbenchOrigins } from "../workbench/auth.js";
import { notifyWorkspaceByFeishu } from "./feishu.js";

import { DeliveryError } from "./delivery.js";
import { notifyWorkspaceByTelegram } from "./telegram.js";

const channels = { feishu: notifyWorkspaceByFeishu, telegram: notifyWorkspaceByTelegram };
const events = { approval: "等待人工确认", failed: "运行失败", completed: "运行完成" };
const kinds = { chat: "聊天", automation: "定时任务" };

async function deliver(delivery) {
  return withDatabaseScope({ workspaceId: delivery.workspace_id }, async () => {
    const client = database();
    const key = [delivery.id, delivery.attempts];
    const { rows: [{ eligibility }] } = await client.query(
      "SELECT workbench_scope.notification_eligibility($1,$2) AS eligibility", key);
    if (eligibility === "leaseLost") return;
    let status = "skipped";
    let code = eligibility;
    let retryAfter = 0;
    if (eligibility === "eligible") {
      const link = new URL("/", workbenchOrigins()[0]);
      link.searchParams.set("notice", delivery.id);
      const content = `Agent 工作台 · ${kinds[delivery.kind]} · ${events[delivery.event_type]}\n${link.href}`;
      try {
        await channels[delivery.channel](delivery.workspace_id, content, delivery.destination_revision);
        status = "sent";
        code = "accepted";
      } catch (error) {
        if (error instanceof DeliveryError) {
          status = error.outcome;
          code = error.code;
          retryAfter = error.retryAfter;
        } else if (error.message === "connectionDisabled") {
          code = "destinationUnavailable";
        } else if (error.message === "invalidCredential") {
          status = "failed";
          code = "invalidCredential";
        } else {
          // A failure with no definitive provider response must not trigger another POST.
          status = "unknown";
          code = "deliveryInterrupted";
        }
      }
    }
    await client.query("SELECT workbench_scope.settle_notification($1,$2,$3,$4,$5)", [...key, status, code, retryAfter]);
  });
}

export async function runNotificationWorker(signal) {
  await Promise.all(Object.keys(channels).map((channel) => runChannel(channel, signal)));
}

async function runChannel(channel, signal) {
  while (!signal.aborted) {
    try {
      const { rows: [delivery] } = await database().query("SELECT * FROM workbench_scope.claim_notification($1)", [channel]);
      if (delivery) {
        await deliver(delivery);
        continue;
      }
    } catch (error) {
      console.error("Notification worker error", error.code || error.name);
    }
    await delay(1000, undefined, { signal }).catch((error) => { if (!signal.aborted) throw error; });
  }
}
