// Explicit online evaluation against an isolated test workspace, never run in CI.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { settingsFor, testApi, until } from "./local-http.mjs";

const [dataset, operation = "prepare", from = "1", to = from] = process.argv.slice(2);
assert.ok(["vue", "holdout"].includes(dataset));
const api = await testApi();
const dir = ".w7-runs/tests/" + dataset;
const name = "W7 validation " + dataset;
const path = dir + "/library";
const read = async (file) => JSON.parse(await readFile(file, "utf8"));
await mkdir(dir, { recursive: true });
if (operation === "prepare") {
  const { id } = await api("knowledge/create", { name });
  await writeFile(path, id, { flag: "wx" });
  const root = "knowledge/" + id + "/";
  await api(root + "settings", await settingsFor(api, id, { name, enabled: true, models: ["glm"], bindings: [] }));
  const put = (file, data) => api(root + "upload?path=" + encodeURIComponent(file), data);
  if (dataset === "vue") {
    const docs = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          `
from verify import open_verified,ARCHIVES,load_inputs
import json
with open_verified(ARCHIVES/"W7-GLM.zip") as z:
    index,qs,anchors=load_inputs(z)
    print(json.dumps({key:z.read("corpus/"+key+".md").decode() for key in index.descriptions},ensure_ascii=False))
`,
        ],
        { cwd: "scripts/w7", maxBuffer: 10 * 1024 ** 2 }
      )
    );
    for (const [key, source] of Object.entries(docs)) await put(key + ".md", Buffer.from(source));
  } else {
    for (const [file, meta] of Object.entries(await read(".w7-runs/holdout/manifest.json"))) {
      const data = await readFile(".w7-runs/holdout/corpus/" + file);
      assert.equal(createHash("sha256").update(data).digest("hex"), meta.sha256);
      await put(file, data);
    }
  }
  const ready = await until(
    async () => (await api("knowledge/list")).find((c) => c.id === id && !c.pending && !c.running),
    600000
  );
  console.log("Indexed", ready.ready, ready.total);
  assert.equal(ready.ready, dataset === "vue" ? 131 : 100);

  await until(async () => (await api("knowledge/list")).some((c) => c.id === id && !c.pending && !c.running), 600000);
} else {
  const id = await readFile(path, "utf8");
  const root = "knowledge/" + id + "/";
  const library = (await api("knowledge/list")).find((c) => c.id === id);
  assert.equal(library.name, name);
  assert.equal(library.ready, dataset === "vue" ? 131 : 100);
  if (operation === "wiki") {
    const opts = await api(root + "wiki");
    await api(root + "wiki", {
      op: "enable",
      model: "glm",
      endpoint: opts.models.find((m) => m.id === "glm").endpoint,
      zone: "Asia/Shanghai",
      assist: true,
    });
  } else {
    assert.ok(["B", "C", "recheck"].includes(operation));
    const questions =
      dataset === "vue"
        ? (await readFile("docs/plan/W7-评测基线/questions.txt", "utf8"))
            .trim()
            .split("\n")
            .map((s) => s.split("|")[1])
        : await read(".w7-runs/holdout/blind.json");
    for (let i = Number(from); i <= Number(to); i++) {
      const out = dir + "/" + operation + i + ".json";
      const prior = await read(out).catch(() => null);
      if (prior) continue;
      const chat = randomUUID(),
        runId = randomUUID();
      const start = Date.now();
      await api("chat", {
        id: chat,
        runId,
        model: "glm",
        prompt: questions[i - 1],
        locale: "zh-CN",
        knowledge: { mode: "only", ids: [id] },
      });
      const r = await until(async () => {
        const run = (await api("workbench/chats/" + chat)).runs.find((t) => t.id === runId);
        return run && !["queued", "running"].includes(run.status) && run;
      }, 300000);
      const record = {
        i,
        runId,
        answer: r.answer,
        status: r.status,
        error: r.error,
        ms: Date.now() - start,
        usage: r.usage,
        refs: r.knowledgeRefs,
      };
      console.log(
        i,
        r.status,
        r.error,
        record.ms,
        r.knowledgeRefs?.filter((b) => b.cited).length,
        r.answer?.slice(0, 80)
      );
      if (r.status !== "completed") throw new Error("Stopped on failed run");
      await writeFile(out, JSON.stringify(record), { flag: "wx" });
    }
  }
}
