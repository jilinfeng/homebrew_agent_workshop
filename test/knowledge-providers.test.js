import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalKnowledgeProvider, ImaKnowledgeProvider } from "../src/knowledge/providers.js";

test("local and simulated ima implement the same read-only interface, with explicit remote query consent", async () => {
  const env = process.env.W7_EXTERNAL;
  try {
    const sent = [];
    let granted = true;
    const source = {
      runId: "one",
      listCollections: async () => (granted ? [{ id: "ok" }, { id: "excluded" }] : []),
      listDocuments: async () => ({ items: [{ id: "one", title: "document", summary: "untrusted" }], next: null }),
      allowQuery: (_id, q) => q === "approved",
      search: async (id, q) => {
        sent.push([id, q]);
        return [{ title: "source", document_id: "one", summary: "no", url: "no" }];
      },
      read: async (id, doc) => ({ collection_id: id, document_id: doc, body: "current", url: "no" }),
    };
    const remote = new ImaKnowledgeProvider(source, ["ok"]);
    const local = new LocalKnowledgeProvider("test");
    for (const provider of [remote, local])
      for (const name of ["listCollections", "listDocuments", "search", "read", "resolveCitation"])
        assert.equal(typeof provider[name], "function");
    assert.equal(local.capabilities.stable, true);
    assert.equal(remote.capabilities.derive, false);
    process.env.W7_EXTERNAL = "off";
    await assert.rejects(remote.listCollections());
    process.env.W7_EXTERNAL = "on";
    await assert.rejects(remote.search("excluded", "approved"));
    await assert.rejects(remote.search("ok", "local snippet"));
    const {
      hits: [hit],
    } = await remote.search("ok", "approved");
    assert.deepEqual(sent, [["ok", "approved"]]);
    assert.ok(!hit.summary && !hit.url);
    const result = await remote.read(hit);
    assert.equal(result.location, "document");
    await assert.rejects(remote.resolveCitation("ok", "other", result.code));
    assert.equal((await remote.resolveCitation("ok", "one", result.code)).current, true);
    granted = false;
    await assert.rejects(remote.resolveCitation("ok", "one", result.code));
  } finally {
    if (env == null) delete process.env.W7_EXTERNAL;
    else process.env.W7_EXTERNAL = env;
  }
});
