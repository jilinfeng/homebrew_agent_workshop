// Evaluate evidence recall with *frozen* planner output. No model or answer grading.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { testApi, until } from "./local-http.mjs";
import { rawDatabase, withDatabaseScope, database } from "../../src/database/client.js";
import { rank } from "../../src/knowledge/query.js";
import { fuse } from "../../src/knowledge/retrieve.js";

const api = await testApi();
const { id: workspace } = await api("workspace");
const env = process.env;
assert.equal(new URL(env.W7_WEB_URL).hostname, "127.0.0.1");
env.DATABASE_URL = env.W7_WEB_URL;
const userId = (await rawDatabase().query('SELECT id FROM "user" WHERE email=$1', ["owner-a@example.test"])).rows[0]
  .id;
const { id } = await api("knowledge/create", { name: "W7.2 归档回放" });
const root = "knowledge/" + id + "/";
const src = JSON.parse(
  execFileSync(
    "python3",
    [
      "-c",
      `
from verify import open_verified,ARCHIVES,load_inputs
import json
with open_verified(ARCHIVES/"W7-GLM.zip") as z:
    index,qs,anchors=load_inputs(z)
    print(json.dumps({"corpus":{key:z.read("corpus/"+key+".md").decode() for key in index.descriptions},
      "wiki9":json.loads(z.read("traces/09C.json")), "traces":[json.loads(z.read(f"traces/{n:02}B.json")) for n in range(1,41)]},ensure_ascii=False))
`,
    ],
    { cwd: "scripts/w7", maxBuffer: 10 * 1024 ** 2 }
  )
);
const anchors = (await readFile("docs/plan/W7-评测基线/anchors.txt", "utf8")).trim().split("\n");
try {
  const start = performance.now();
  for (const [name, raw] of Object.entries(src.corpus))
    await api(root + "upload?path=" + name + ".md", Buffer.from(raw));
  await until(
    async () => (await api("knowledge/list")).some((c) => c.id === id && !c.pending && !c.running && c.ready === 131),
    90000
  );
  console.log("Upload and index", Math.round(performance.now() - start), "ms");
  await withDatabaseScope({ workspaceId: workspace, userId }, async () => {
    const rows = (
      await database().query(
        `SELECT document_id,ordinal,locator,path FROM kb_blocks b
      JOIN kb_documents d ON b.document_id=d.id AND b.revision_id=d.revision_id WHERE d.collection_id=$1`,
        [id]
      )
    ).rows;
    console.log("Blocks", rows.length);
    const map = new Map(rows.map((r) => [r.path.split("/").at(-1).slice(0, -3), r.document_id]));
    const locations = new Map(rows.map((r) => [r.document_id + "/" + r.ordinal, r.locator]));
    function covers(selected, expected) {
      return expected.split(" ").every((group) =>
        group.split(",").some((anchor) => {
          const [key, line] = anchor.split(":");
          return selected.some((b) => {
            const loc = locations.get(b.document_id + "/" + b.ordinal);
            return b.document_id === map.get(key) && loc.start <= Number(line) && loc.end >= Number(line);
          });
        })
      );
    }
    const totals = [0, 0, 0],
      elapsed = [];
    for (const [i, t] of src.traces.entries()) {
      const now = performance.now();
      const first = await rank(workspace, [id], t.question);
      const next = await rank(workspace, [id], t.plan.text.replace(/[VRP][0-9]{2}/g, " "));
      const chosen = t.chosen.map((key) => map.get(key));
      if (i === 8) {
        const hints = await rank(workspace, [id], src.wiki9.plan.text.replace(/[VRP][0-9]{2}/g, " "));
        console.log(
          "09C original/improved",
          ["original", "improved"].map((route) =>
            covers(
              fuse(
                first,
                hints,
                src.wiki9.chosen.map((key) => map.get(key)),
                route
              ),
              anchors[i]
            )
          )
        );
      }
      const groups = [
        fuse(first, [], [], "original"),
        fuse(first, next, chosen, "original"),
        fuse(first, next, chosen),
      ];
      elapsed.push(performance.now() - now);
      if (i >= 32) continue;
      const scores = groups.map((group, j) => {
        assert.ok(group.length <= 7);
        const ok = covers(group, anchors[i]);
        totals[j] += Number(ok);
        return ok;
      });
      if ([9, 11, 22, 31].includes(i + 1) || scores[1] !== scores[2]) console.log(i + 1, scores.map(Number));
    }
    elapsed.sort((a, b) => a - b);
    console.log(
      "A B improved",
      totals,
      "SQL dual-search p50/p95 (ms)",
      Math.round(elapsed[19]),
      Math.round(elapsed[37])
    );
  });
} finally {
  await api(root + "remove", {});
  await rawDatabase().end();
}
