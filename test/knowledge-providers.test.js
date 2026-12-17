import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalKnowledgeProvider } from "../src/knowledge/providers.js";
import { transport, markdown, searchIma, membership } from "../src/knowledge/ima-api.js";

const binding = { library: "lib", folder: "allowed" };
const hit = { media_id: "one", title: "test.md", parent_folder_id: "leaf", media_type: 7 };
function page(parent = "allowed", items = [hit]) {
  return {
    current_path: [
      { folder_id: "root" },
      { folder_id: parent, parent_folder_id: "root" },
      { folder_id: "leaf", parent_folder_id: parent },
    ],
    knowledge_list: items,
    is_end: true,
  };
}
test("local provider stays independent; ima rejects non-read operations before sending", async () => {
  const local = new LocalKnowledgeProvider("test");
  for (const name of ["listCollections", "listDocuments", "search", "read", "resolveCitation"])
    assert.equal(typeof local[name], "function");
  assert.equal(local.capabilities.stable, true);
  await assert.rejects(transport({})("add_knowledge", {}), /imaUnavailable/);
});
test("ima checks library, directory IDs and paged membership before reading", async () => {
  let pages = 0,
    reads = 0;
  const api = async (method, data) => {
    assert.equal(data.knowledge_base_id, "lib");
    if (method === "search_knowledge") {
      assert.deepEqual(data, { knowledge_base_id: "lib", query: "核验", cursor: "" });
      return { info_list: [hit] };
    }
    assert.equal(data.folder_id, "leaf");
    pages++;
    return pages === 4 ? page() : { ...page("allowed", []), is_end: false, next_cursor: String(pages) };
  };
  const res = await searchIma(api, binding, "核验", async (id) => {
    assert.equal(id, "one");
    reads++;
    return "# 核验";
  });
  assert.equal(pages, 4);
  assert.equal(reads, 1);
  assert.equal(res.docs[0].text, "# 核验");
});
test("ima excludes sibling titles and repeated sibling hits without reading them", async () => {
  const api = async (method) =>
    method === "search_knowledge" ? { info_list: [hit, { ...hit, media_id: "two" }] } : page("sibling");
  const result = await searchIma(api, binding, "核验", assert.fail);
  assert.deepEqual(result.docs, []);
  assert.deepEqual(result.titles, []);
});
test("ima fails closed on broken ancestry, stale IDs or cyclic cursors", async () => {
  const broken = page();
  broken.current_path[2].parent_folder_id = "other";
  await assert.rejects(membership(async () => broken, binding)(hit), /imaIncomplete/);
  assert.equal(await membership(async () => page("allowed", []), binding)(hit), false);
  await assert.rejects(
    membership(async () => ({ ...page("allowed", []), is_end: false, next_cursor: "loop" }), binding)(hit),
    /imaIncomplete/,
  );
});
test("ima never treats titles as evidence or follows arbitrary media links", async () => {
  const api = async () => ({ info_list: [{ ...hit, media_type: 1 }] });
  const result = await searchIma(api, { library: "lib" }, "核验", assert.fail);
  assert.equal(result.issue, "imaTitles");
  assert.equal(result.docs.length, 0);
  for (const url of [
    "https://localhost",
    "http://skb.ima.myqcloud.com",
    "https://skb.ima.myqcloud.com.example.com",
  ]) {
    await assert.rejects(markdown({ media_type: 7, url_info: { url } }), /imaUnavailable/);
  }
  await assert.rejects(
    markdown({
      media_type: 7,
      url_info: { url: "https://skb.ima.myqcloud.com/", headers: { Authorization: "secret" } },
    }),
    /imaUnavailable/,
  );
});

test("rank titles locally before two reads without sending the question to ima", async () => {
  const items = ["订单导入", "订单纠错", "订单汇总规则", "订单汇总规则补充"].map((title, i) => ({
    ...hit,
    title,
    media_id: String(i),
  }));
  const api = async (method, data) => {
    if (method === "search_knowledge") {
      assert.deepEqual(data, { query: "订单", cursor: "", knowledge_base_id: "lib" });
      return { info_list: items };
    }
    return page("allowed", items);
  };
  const reads = [];
  await searchIma(
    api,
    binding,
    "订单",
    async (id) => {
      reads.push(id);
      return "example";
    },
    "订单的汇总规则是什么？",
  );
  assert.deepEqual(reads, ["2", "3"]);
});
