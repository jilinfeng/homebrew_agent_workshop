import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function settingsFor(api, id, values) {
  const row = (await api("knowledge/list")).find((c) => c.id === id);
  return {
    ...values,
    settingsVersion: row.settingsVersion,
    endpoints: Object.fromEntries(values.models.map((m) => [m, row.destinations[m].hash])),
  };
}

export async function replaceSource(api, root, path, bytes) {
  const { token } = await api(root + "replacement-target", { path });
  return api(root + "upload?path=" + encodeURIComponent(path) + "&replace=" + token, bytes);
}

export async function testApi(onLogin) {
  const base = process.env.BETTER_AUTH_URL;
  assert.equal(base, "http://127.0.0.1:39541");
  const login = await fetch(base + "/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ email: "owner-a@example.test", password: process.env.W7_TEST_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  onLogin?.(cookie);
  return async (path, data, expected) => {
    const binary = Buffer.isBuffer(data);
    const r = await fetch(base + "/api/" + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        Cookie: cookie,
        Origin: base,
        "Content-Type": binary ? "application/octet-stream" : "application/json",
      },
      body: binary ? data : JSON.stringify(data),
    });
    const value = r.headers.get("content-type")?.includes("application/json") ? await r.json() : await r.text();
    if (expected ? r.status !== expected : !r.ok)
      throw new Error(path + " " + r.status + " " + JSON.stringify(value).slice(0, 220));
    return value;
  };
}
export async function until(fn, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(150);
  }
  throw new Error("Condition timed out");
}
