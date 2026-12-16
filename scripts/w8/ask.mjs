import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { testApi, until } from "../w7/local-http.mjs";
import { hash, task, grade } from "./cases.mjs";
const { OUT, H, MODE, P1_DATA_DIR, BETTER_AUTH_URL } = process.env;
const t = task(
  H,
  H === "W01" ? JSON.parse(fs.readFileSync(OUT + "/logs.json")) : null,
);
let cookie;
const api = await testApi((c) => (cookie = c));
const workspace = (await api("workspace")).id;
const project = await api("projects", { name: H, files: [] }, 201);
const root = join(P1_DATA_DIR, "projects", workspace, project.id, "files");
const snapshot = () =>
  Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((x) => !x.isDirectory())
      .map((x) => {
        const path = join(x.parentPath, x.name);
        return [
          path.slice(root.length + 1),
          x.isFile() ? hash(fs.readFileSync(path)) : "invalid",
        ];
      }),
  );
for (const [path, content] of Object.entries(t.inputs))
  await api("projects/" + project.id + "/file", { path, content });
assert.deepEqual(
  snapshot(),
  Object.fromEntries(Object.entries(t.inputs).map(([k, v]) => [k, hash(v)])),
);
const id = crypto.randomUUID(),
  started = Date.now(),
  runs = [],
  downloads = [];
for (const prompt of t.turns) {
  const runId = crypto.randomUUID();
  await api("chat", {
    id,
    runId,
    model: "deepseek",
    projectId: project.id,
    prompt,
    locale: "zh-CN",
    approvalMode: "auto",
  });
  const r = await until(async () => {
    const run = (await api("workbench/chats/" + id)).runs.find(
      (x) => x.id === runId,
    );
    return (
      run &&
      (run.approvalState === "waitingApproval" ||
        !["queued", "running"].includes(run.status)) &&
      run
    );
  }, 240000);
  runs.push(r);
  fs.writeFileSync(OUT + "/" + H + ".trace", JSON.stringify(runs));
  console.log(
    H,
    r.status,
    r.error,
    r.approvalState,
    r.artifacts.map((a) => a.name),
  );
  if (r.status !== "completed") break;
  for (const a of r.artifacts) {
    const resp = await fetch(
      BETTER_AUTH_URL + "/api/workbench/artifacts/" + a.id + "/download",
      { headers: { cookie }, redirect: "error" },
    );
    assert(resp.ok);
    const data = Buffer.from(await resp.arrayBuffer());
    assert.equal(hash(data), a.sha256);
    downloads.push({ name: a.name, content: data.toString() });
    fs.writeFileSync(OUT + "/" + H + "-" + a.id + ".download", data);
  }
}
const last = runs.at(-1);
const issues = grade(t, snapshot(), downloads, last.answer ?? "");
if (last.status !== "completed")
  issues.unshift(
    last.approvalState === "waitingApproval" ? "waitingApproval" : "runFailed",
  );
if (runs[0].artifacts.length && t.turns.length > 1)
  issues.push("earlyDelivery");
const result = {
  id: H,
  mode: MODE,
  taskDigest: hash(JSON.stringify(t)),
  ms: Date.now() - started,
  turns: runs.length,
  downloads: downloads.map((a) => ({ name: a.name, hash: hash(a.content) })),
  issues,
};
console.log(result);
fs.writeFileSync(OUT + "/" + H + ".json", JSON.stringify(result, null, 2), {
  flag: "wx",
});
if (MODE === "mock") assert.deepEqual(issues, []);
