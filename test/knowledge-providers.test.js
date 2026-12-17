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
  assert.equal(res.docs[0].pageHint, "3");
  const verify = membership(async (_, { cursor }) => {
    assert.equal(cursor, "3");
    pages++;
    return page();
  }, binding);
  assert(await verify({ ...hit, pageHint: res.docs[0].pageHint }));
  assert.equal(pages, 5);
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

test("ima page hints recheck scope and handle changed pagination without double fetching", async () => {
  const calls = [];
  const hinted = { ...hit, pageHint: "3" };
  const check = membership(async (_, { cursor }) => {
    calls.push(cursor);
    if (cursor === "3") return { ...page("allowed", []), is_end: false, next_cursor: "4" };
    if (cursor === "") return { ...page("allowed", []), is_end: false, next_cursor: "3" };
    return page();
  }, binding);
  assert.equal(await check(hinted), true);
  assert.deepEqual(calls, ["3", "", "4"]);
  assert.equal(await membership(async () => page("other"), binding)(hinted), false);
  assert.equal(await membership(async () => page("allowed", [{ ...hit, media_type: 1 }]), binding)(hinted), false);
  let attempts = 0;
  await assert.rejects(
    membership(async () => {
      attempts++;
      throw new Error("imaDenied");
    }, binding)(hinted),
    /imaDenied/,
  );
  assert.equal(attempts, 1);
});

test("ima breaks title ties with local headings and caps reads and evidence", async () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ ...hit, media_id: String(i), title: "订单" + i }));
  const api = async (method, data) => {
    if (method !== "search_knowledge") return page("allowed", items);
    assert.deepEqual(data, { knowledge_base_id: "lib", query: "订单", cursor: "" });
    return { info_list: [items[0], ...items] };
  };
  for (const target of [0, 2, 4, 6]) {
    const reads = [];
    const result = await searchIma(
      api,
      binding,
      "订单",
      async (id) => {
        reads.push(id);
        return Number(id) === target ? "订单" + "x".repeat(5000) + "\n## 订单判重\n目标" : "订单";
      },
      "订单判重规则",
    );
    assert.equal(result.attempts, Math.min(5, Math.max(2, target + 1)));
    assert.deepEqual(
      reads,
      items.slice(0, result.attempts).map((i) => i.media_id),
    );
    assert.equal(result.docs.length, 2);
    if (target < 5) assert.match(result.docs[0].text, /目标/);
  }
});

test("ima distinguishes transport, permission, rate and malformed response errors", async (t) => {
  const api = transport({});
  const mock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error();
  });
  for (const [status, body, error] of [
    [503, "", "imaUpstream"],
    [403, "", "imaHttpDenied"],
    [429, "", "imaLimited"],
    [200, '{"code":110030}', "imaDenied"],
    [200, '{"code":0}', "imaInvalidResponse"],
    [200, "{", "imaInvalidResponse"],
  ]) {
    mock.mock.mockImplementation(async () => new Response(body, { status }));
    await assert.rejects(api("search_knowledge", {}), new RegExp(error));
  }
});
