import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { testApi, until } from "./local-http.mjs";
import pg from "pg";
const api = await testApi();
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.port, process.env.W7_DB_PORT);
const owner = new pg.Pool({ connectionString: url.href });
const { id } = await api("knowledge/create", { name: "W7.3 混合解析" });
const root = "knowledge/" + id + "/";
const folder = ".w7-runs/parsers/";
const manifest = JSON.parse(await readFile(folder + "manifest.json"));
const upload = (name, bytes, replace = false) =>
  api(root + "upload?path=" + encodeURIComponent(name) + (replace ? "&replace" : ""), bytes);
const imageCount = async () =>
  Number((await owner.query("SELECT count(*) FROM kb_images WHERE collection_id=$1", [id])).rows[0].count);
try {
  await upload("00.pdf", Buffer.from("broken pdf"));
  await upload("01.docx", Buffer.from("not a zip"));
  for (const name of Object.keys(manifest)) await upload(name, await readFile(folder + "corpus/" + name));
  const count = Object.keys(manifest).length + 2;
  await until(
    async () =>
      (await api("knowledge/list")).some((r) => r.id === id && r.total === count && !r.pending && !r.running),
    150000
  );
  const docs = await api(root + "documents");
  console.log(docs.map((d) => [d.path.split("/").at(-1), d.state, d.issue]));
  assert.equal(docs.filter((d) => d.issue === "invalidDocument").length, 2);
  assert.equal(docs.filter((d) => d.issue === "convertLegacy").length, 8);
  assert.equal(await imageCount(), 20);
  let verified = 0;
  for (const d of docs.filter((d) => !d.issue || d.state === "partial")) {
    const name = d.path.split("/").at(-1);
    const parts = [];
    for (let i = 0; i < 20; i++) {
      const read = await api(root + "read", { document_id: d.id, revision_id: d.revision_id, ordinal: i });
      const b = read.blocks.find((b) => b.ordinal === i);
      parts.push(b);
      if (b.locator.page || b.locator.slide) assert.match(read.jpeg.slice(0, 4), /^\/9j\//);
      if (!read.blocks.some((b) => b.ordinal === i + 1)) break;
    }
    for (const [page, type, wanted] of manifest[name].checks) {
      const matches = parts.filter((b) => (b.locator.page ?? b.locator.slide ?? 1) === page);
      assert.ok(
        matches.some(
          (b) =>
            [wanted].flat().every((token) => b.body.includes(token)) &&
            (type !== "备注" || b.locator.kind === "notes")
        ),
        JSON.stringify([name, page, type, wanted])
      );
      verified++;
    }
  }
  const results = await api(root + "search", { query: "退件凭证" });
  const ref = results.hits.find((r) => r.locator.page === 3);
  assert.ok(ref);
  await upload(ref.path.split("/").at(-1), Buffer.from("invalid replacement"), true);
  await api(root + "read", ref, 404);
  await until(async () => (await imageCount()) === 17);
  console.log("Verified", verified, "checks, 20 previews, missing/corrupt files, replacement and cascade cleanup");
} finally {
  await api(root + "remove", {});
  assert.equal(await imageCount(), 0);
  await owner.end();
}
