// Loaded only by check.sh --ima on the disposable local database.
import assert from "node:assert/strict";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
assert.equal(process.env.P5_TEST_URL, "http://127.0.0.1:39541");
assert.equal(new URL(process.env.DATABASE_URL).hostname, "127.0.0.1");
const original = globalThis.fetch;
const hit = { media_id: "doc", title: "example.md", parent_folder_id: "child", media_type: 7 };
const folder = { media_id: "child", media_type: 99, title: "Example" };
const path = [
  { folder_id: "root", name: "Root" },
  { folder_id: "child", parent_folder_id: "root", name: "Example" },
];
const url = "https://skb.ima.myqcloud.com/mock?sign=never-echo";
globalThis.fetch = async (input, init) => {
  const target = new URL(input.url ?? input);
  if (target.hostname !== "ima.qq.com") return original(input, init);
  const request = new Request(input, init);
  if (request.headers.get("ima-openapi-apikey") !== "synthetic-key") return Response.json({ code: 110030 });
  const data = await request.json();
  const ok = (data) => Response.json({ code: 0, data });
  switch (target.pathname.split("/").pop()) {
    case "search_knowledge_base":
      return ok({ info_list: [{ kb_id: "lib", kb_name: "Test ima" }], is_end: true });
    case "get_knowledge_base":
      return ok({ infos: { lib: { name: "Test ima" } } });
    case "get_knowledge_list":
      return ok(
        data.folder_id
          ? { current_path: path, knowledge_list: [hit], is_end: true }
          : { current_path: path.slice(0, 1), knowledge_list: [folder], is_end: true },
      );
    case "search_knowledge":
      assert.equal(data.knowledge_base_id, "lib");
      if (data.query === "限流") return Response.json({ code: 110021 });
      assert.equal(data.query, "核验");
      return ok({ info_list: [hit] });
    case "get_media_info":
      return ok({ media_type: 7, url_info: { url } });
    default:
      throw Error("unexpected operation");
  }
};
const originalGet = https.get;
https.get = function (target, options, callback) {
  if (target.href !== url) return originalGet.call(this, target, options, callback);
  const stream = Readable.from([Buffer.from("# 核验\n## 核验样例字段\n样例字段为绿色。")]);
  queueMicrotask(() =>
    callback(Object.assign(stream, { statusCode: 200, headers: { "content-type": "text/markdown" } })),
  );
  return new EventEmitter();
};
syncBuiltinESMExports();
