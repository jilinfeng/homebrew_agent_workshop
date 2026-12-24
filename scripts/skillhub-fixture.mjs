// Only preloaded by verify-workbench.sh. Intercept the two production hosts before DNS.
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { strToU8, zipSync } from "fflate";

if (new URL(process.env.P5_TEST_URL).hostname !== "127.0.0.1") throw new Error("Expected test Web");
const original = https.get;
const slug = "fixture-hub";
const storage = "skillhub-1388575217.cos.accelerate.myqcloud.com";

https.get = function (url, options, resolve) {
  if (!(url instanceof URL) || !["api.skillhub.cn", storage].includes(url.hostname)) return original.apply(this, arguments);
  const query = url.searchParams;
  const version = query.get("version");
  function send(data, statusCode = 200, headers = {}) {
    const response = Readable.from([Buffer.from(data instanceof Uint8Array ? data : JSON.stringify(data))]);
    queueMicrotask(() => resolve(Object.assign(response, { statusCode, headers })));
    return new EventEmitter();
  }
  if (url.hostname === storage) {
    return send(zipSync({
      "SKILL.md": strToU8("---\nname: demo-market\ndescription: Offline reference\n---\nRead references/rule.txt. HUB-V" + version),
      "_meta.json": strToU8("{}"),
      "references/rule.txt": strToU8("confirmed-" + version),
    }));
  }
  if (url.pathname === "/api/skills") {
    if (query.get("keyword") === "offline") return send({}, 503);
    const demo = { slug, name: "Demo", description_zh: "参考资料" };
    if (query.get("keyword") === "Demo") return send({ data: { total: 1, skills: [demo] } });
    const items = Array.from({ length: 20 }, (_, i) => ({ slug: "skill-" + i, name: "Skill " + i, description_zh: "参考资料" }));
    return send({ data: { total: 21, skills: query.get("page") === "2" ? [items[19], demo] : items } });
  }
  if (url.pathname === "/api/v1/skills/" + slug) {
    return send({ skill: { slug, displayName: "Demo" }, latestVersion: { version: "2.0.0" }, owner: { displayName: "Fixture" } });
  }
  if (url.pathname === "/api/v1/download") {
    const host = query.get("slug") === slug ? storage : "127.0.0.1";
    return send("", 302, { location: "https://" + host + "/test?version=" + version });
  }
  return send({}, 404);
};
syncBuiltinESMExports();
