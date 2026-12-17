import { withChrome } from "../chrome-session.mjs";
import assert from "node:assert/strict";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { testApi, until } from "./local-http.mjs";
const base = process.env.P5_TEST_URL;
const api = await testApi();
const { id: w } = await api("workspace");
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const sql = async (text, values) => (await db.query(text, values)).rows;
const headers = { "content-type": "application/json", origin: base };
async function login(path, email) {
  const res = await fetch(base + path, {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password: process.env.W7_TEST_PASSWORD }),
  });
  assert.equal(res.status, 200);
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}
const cookie = await login("/api/admin/auth/sign-in/email", "trace@example.test");
async function admin(path, input, expected = 200) {
  const res = await fetch(base + "/api/admin/" + path, {
    method: input ? "POST" : "GET",
    headers: { ...headers, cookie },
    body: JSON.stringify(input),
  });
  assert.equal(res.status, expected, path);
  return res.json();
}
const credentials = "workspaces/" + w + "/credentials";
const tg = credentials + "/telegram";
const token = "123456789:" + "A".repeat(35);
const bind = {
  reason: "Synthetic test",
  action: "bind",
  expectedVersion: null,
  credential: token,
  chatId: "-100123456",
};
const config = async (enabled, feishu = true) => {
  const state = await admin("configuration");
  state.document.capabilities.telegram = enabled;
  state.document.capabilities.feishu = feishu;
  await admin("configuration", {
    reason: "Synthetic test",
    document: state.document,
    expectedVersion: state.version,
    expectedPlatformVersion: state.effective.platformVersion,
  });
};
const preferences = { approvals: true, failures: true, completions: true };
const get = () => api("notifications");
async function enqueue(kind, event, approval = null) {
  const id = randomUUID();
  for (let i = 0; i < 2; i++)
    await sql("SELECT workbench_notifications.enqueue($1,$2,$3,NULL,$3,$4,$5)", [w, kind, id, event, approval]);
  return id;
}
const delivery = async (id, channel, status) =>
  until(async () => {
    const row = (await get()).notifications.find((x) => x.run_id === id && x.channel === channel);
    if (row?.status === status) return row;
    if (row && ["sent", "failed", "unknown", "skipped"].includes(row.status)) assert.fail(JSON.stringify(row));
  });
try {
  await admin(tg, { ...bind, reason: token }, 400);
  const bound = await admin(tg, bind);
  assert(!JSON.stringify(await admin(credentials)).includes(token));
  assert(
    !(
      await sql("SELECT ciphertext FROM p5_telegram_credentials WHERE workspace_id=$1", [w])
    )[0].ciphertext.includes(token),
  );
  assert.equal((await admin(credentials)).telegram.verified, false);
  const subscription = { ...preferences, channel: "telegram", revision: bound.revision };
  await api("notifications", subscription, 409);
  await admin(tg + "/test", { expectedVersion: bound.revision }, 409);
  await config(true);
  await api("notifications", subscription, 409);
  await admin(tg + "/test", { expectedVersion: bound.revision });
  assert.equal((await admin(credentials)).telegram.verified, true);
  assert.deepEqual((await get()).telegram, {
    revision: bound.revision,
    approvals: false,
    failures: false,
    completions: false,
  });
  await enqueue("chat", "failed");
  assert.equal((await get()).notifications.length, 0);
  const feishu = await admin(credentials + "/feishu", {
    ...bind,
    credential: "https://open.feishu.cn/open-apis/bot/v2/hook/" + randomUUID(),
  });
  const feishuTest = credentials + "/feishu/test";
  await admin(feishuTest, { expectedVersion: randomUUID() }, 409);
  await config(true, false);
  await admin(feishuTest, { expectedVersion: feishu.revision }, 409);
  await config(true);
  await admin(feishuTest, { expectedVersion: feishu.revision });
  await api("notifications", preferences);
  await api("notifications", subscription);
  const id = await enqueue("automation", "failed");
  const retry = await delivery(id, "telegram", "retrying");
  assert(Date.parse(retry.next_attempt_at) - Date.parse(retry.deliveries[0].finishedAt) >= 29999);
  await delivery(id, "feishu", "sent");
  assert.equal((await get()).notifications.length, 2);
  await sql("UPDATE p5_notifications SET next_attempt_at=now() WHERE id=$1", [retry.id]);
  assert.equal((await delivery(id, "telegram", "sent")).attempts, 2);
  const other = await login("/api/auth/sign-in/email", "b@example.test");
  assert.equal(
    (await fetch(base + "/api/notifications/" + retry.id, { headers: { ...headers, cookie: other } })).status,
    404,
  );
  if (process.env.P5_TEST_CHROME) {
    await withChrome(base, async ({ signIn, evaluate, wait }) => {
      await signIn("a");
      await wait(() => evaluate("!!document.querySelector('.open-nav')"), "nav");
      await evaluate("document.querySelector('.open-nav').click()");
      await evaluate(
        "[...document.querySelectorAll('.feature-link')].find(b=>/通知|Notifications/.test(b.textContent)).click()",
      );
      await wait(
        () => evaluate("document.querySelectorAll('.notification-form').length===2"),
        "two notification channels",
      );
      assert(
        await evaluate("document.querySelectorAll('.notification-form')[1].textContent.includes('Telegram')"),
      );
      assert(await evaluate("document.querySelectorAll('.notification-form input:checked').length===6"));
      await evaluate(
        "document.querySelectorAll('.notification-form')[1].querySelector('input').click();document.querySelectorAll('.notification-form')[1].requestSubmit()",
      );
      await until(async () => !(await get()).telegram.approvals);
      assert((await get()).preferences.approvals);
    });
    await api("notifications", subscription);
    console.log("Mobile Telegram subscription passed");
  }
  for (const kind of ["chat", "automation"]) {
    const run = randomUUID(),
      session = randomUUID(),
      approval = randomUUID(),
      automation = randomUUID();
    await sql("INSERT INTO p1_sessions(id,workspace_id,title) VALUES($1,$2,'Telegram fixture')", [session, w]);
    await sql(
      `INSERT INTO p1_runs(id,session_id,workspace_id,model,locale,prompt,status,approval)
      VALUES($1,$2,$3,'qwen','zh-CN','private fixture','running',$4)`,
      [run, session, w, { id: approval, expiresAt: new Date(Date.now() + 600000).toISOString() }],
    );
    if (kind === "automation")
      await sql(
        `INSERT INTO p2_runs(id,workspace_id,execution_id,title,topic,model,source,status)
      VALUES($1,$2,$3,'Telegram fixture','','qwen','manual','running')`,
        [automation, w, run],
      );
    for (const seq of [1, 2])
      await sql("INSERT INTO p1_events(run_id,seq,workspace_id,payload) VALUES($1,$2,$3,$4)", [
        run,
        seq,
        w,
        { approval: { id: approval } },
      ]);
    const target = kind === "automation" ? automation : run;
    for (const channel of ["telegram", "feishu"]) {
      const message = await delivery(target, channel, "sent");
      assert.equal((await api("notifications/" + message.id)).approvalId, approval);
    }
    assert.equal((await get()).notifications.filter((x) => x.run_id === target).length, 2);

    for (const event of ["completed", "failed", "approval"]) {
      const run = await enqueue(kind, event, event === "approval" ? randomUUID() : null);
      for (const channel of ["telegram", "feishu"])
        await delivery(run, channel, event === "approval" ? "skipped" : "sent");
    }
  }
  await api("notifications", { ...subscription, failures: false });
  const solo = await enqueue("chat", "failed");
  await delivery(solo, "feishu", "sent");
  assert(!(await get()).notifications.some((x) => x.run_id === solo && x.channel === "telegram"));
  async function hold(event) {
    const run = randomUUID();
    await sql(`INSERT INTO p5_notifications(workspace_id,channel,destination_revision,kind,run_id,event_id,event_type,next_attempt_at)
      VALUES($1,'telegram',$2,'chat',$3,$4,'completed',now()+interval '1 day')`, [w, bound.revision, run, event]);
    return run;
  }
  const unsubscribed = await hold("unsubscribe");
  await api("notifications", { ...subscription, completions: false });
  await api("notifications", subscription);
  assert.equal((await delivery(unsubscribed, "telegram", "skipped")).result_code, "unsubscribed");
  const disabled = await hold("disabled");
  await config(false);
  assert.equal((await get()).telegram.revision, null);
  await config(true);
  assert.equal((await delivery(disabled, "telegram", "skipped")).result_code, "destinationUnavailable");
  const held = randomUUID();
  await sql(
    `INSERT INTO p5_notifications(workspace_id,channel,destination_revision,kind,run_id,event_id,event_type,next_attempt_at)
   VALUES($1,'telegram',$2,'chat',$3,'old-target','completed',now()+interval '1 day')`,
    [w, bound.revision, held],
  );
  const rotated = await admin(tg, { ...bind, action: "rotate", expectedVersion: bound.revision });
  await admin(tg + "/test", { expectedVersion: bound.revision }, 409);
  await admin(tg + "/test", { expectedVersion: rotated.revision });
  await api("notifications", subscription, 409);
  await sql("UPDATE p5_notifications SET next_attempt_at=now() WHERE run_id=$1", [held]);
  assert.equal((await delivery(held, "telegram", "skipped")).result_code, "destinationUnavailable");
  assert.equal((await get()).telegram.completions, false);
  assert.equal((await get()).preferences.completions, true);
  console.log("Telegram and Feishu subscriptions, delivery, retry, stale approval, rotation and isolation passed");
} finally {
  await db.end();
}
