import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function verifySkillHub({ http, json, ownerA, ownerB, chat, chatRun, eventually, cookie }) {
  const base = "/api/capabilities";
  const hub = base + "/skillhub";
  const slug = "fixture-hub";
  const list = async (owner = ownerA) => (await json(base, owner)).skills.filter(skill => skill.hubSlug === slug);
  const preview = version => json(hub + "/preview", { ...ownerA, data: { slug, version } });
  const install = ({ version, digest }, expect = 201) => json(hub + "/install", { ...ownerA, data: { slug, version, digest }, expect });
  const skill = base + "/skills/demo-market";
  await http(hub, { expect: 401 });
  assert.equal((await json(hub + "?keyword=demo", ownerA)).more, true);
  assert.equal((await json(hub + "?page=2", ownerA)).more, false);
  assert.equal((await json(hub + "/" + slug, ownerA)).version, "2.0.0");
  await http(hub + "/preview", { ...ownerA, data: { slug: "redirect", version: "1.0.0" }, expect: 502 });
  const first = await preview("1.0.0");
  assert.deepEqual(first.files, ["references/rule.txt"]);
  await install({ ...first, digest: "0".repeat(64) }, 409);
  assert.deepEqual(await list(), []);
  const [one, duplicate] = await Promise.all([install(first), install(first)]);
  assert.equal(one.id, duplicate.id);
  const file = base + "/skills/" + one.id + "/attachment?path=references%2Frule.txt";
  assert.deepEqual(await list(ownerB), []);
  await http(file, { ...ownerB, expect: 404 });
  await http(skill, { ...ownerB, method: "DELETE", expect: 404 });
  await http(base + "/skills", { ...ownerA, expect: 409, data: {
    version: "3", markdown: first.markdown, keywords: [], attachments: [],
  } });
  const task = { id: randomUUID(), title: "Pinned skill", topic: "Demo", kind: "once", model: "qwen",
    fireAt: "2099-02-01T01:00:00.000Z", skillVersionId: one.id };
  await http("/api/automations/tasks", { ...ownerA, data: task, expect: 201 });
  const binding = async () => (await json("/api/automations", ownerA)).tasks.find(row => row.id === task.id).skill_version_id;
  const use = (id, automatic, textSummary, owner = ownerA, expect = 200) =>
    http(base + "/skills/" + id + "/use", { ...owner, method: "PATCH", expect,
      data: { keywords: ["文本统计"], automatic, textSummary } });
  async function checkMatch(expected, version, phrase = "文本统计") {
    const turn = await chat(ownerA.account, "P5 skill " + phrase, randomUUID(), null, { skillVersionId: version });
    const result = await eventually(() => chatRun(turn, ownerA), row => ["completed", "failed"].includes(row.status));
    assert.equal(result.answer, expected, result.error || result.answer);
  }
  await use(one.id, true, true, ownerB, 404);
  await checkMatch("none restricted", undefined, "demo-market");
  await use(one.id, true, true);
  await checkMatch("1.0.0 restricted");
  await checkMatch("1.0.0 counted", one.id);
  await use(one.id, true, false);
  await checkMatch("1.0.0 restricted", one.id);
  await use(one.id, true, true);
  const two = await install(await preview("2.0.0"));
  assert.equal(await binding(), one.id);
  const installed = await list();
  assert.deepEqual(installed.map(row => row.id), [two.id, one.id]);
  assert.ok(installed.every(row => row.enabled));
  assert.ok(installed[0].manualOnly && !installed[0].textSummary);
  await checkMatch("none restricted");
  await use(two.id, true, false);
  await checkMatch("2.0.0 restricted");
  await checkMatch("1.0.0 counted", one.id);
  await use(one.id, false, false);
  await use(two.id, false, false);
  console.log("Skill matching, explicit script grant, revocation, upgrade and pinned version passed");
  await http(hub + "?keyword=offline", { ...ownerA, expect: 502 });
  const scenario = { account: "a", steps: [{ name: "read_skill_attachment", args: { path: "references/rule.txt" },
    expect: "confirmed-1.0.0" }], present: ["read_skill_attachment"] };
  const run = await chat(ownerA.account, "P5 sandbox fixture " + JSON.stringify(scenario), randomUUID(), null, { skillVersionId: one.id });
  const done = await eventually(() => chatRun(run, ownerA), row => ["completed", "failed"].includes(row.status));
  assert.equal(done.answer, "P5 sandbox scenario passed", done.error || done.answer);
  const toggle = (enabled, expect = 200) => http(skill, { ...ownerA, method: "PATCH", data: { enabled }, expect });
  await toggle(false);
  assert.ok((await list()).every(row => !row.enabled));
  await http("/api/chat", { ...ownerA, expect: 404, data: {
    id: randomUUID(), runId: randomUUID(), model: "qwen", prompt: "disabled", skillVersionId: one.id,
  } });
  await toggle(true);
  await http(skill, { ...ownerA, method: "DELETE" });
  await toggle(true, 404);
  await http(file, { ...ownerA, expect: 404 });
  assert.deepEqual(await list(), []);
  assert.equal((await install(first)).id, one.id);
  assert.equal((await list()).length, 2);
  assert.equal(await binding(), one.id);
  await http(skill, { ...ownerA, method: "DELETE" });
  if (process.env.P5_TEST_CHROME) await verifyMarketBrowser(cookie, ownerA.workspace);
  console.log("SkillHub verified offline through two workspaces, pinned chat attachment, upgrade and reinstall");
}

async function verifyMarketBrowser(cookie, workspace) {
  const { withChrome } = await import("./chrome-session.mjs");
  await withChrome(process.env.P5_TEST_URL, async ({ evaluate, wait, call }) => {
    const split = cookie.indexOf("=");
    await call("Network.setCookie", { url: process.env.P5_TEST_URL, name: cookie.slice(0, split),
      value: cookie.slice(split + 1), path: "/", httpOnly: true });
    await call("Page.navigate", { url: process.env.P5_TEST_URL });
    const click = async selector => {
      const node = 'document.querySelector(' + JSON.stringify(selector) + ')';
      await wait(() => evaluate('Boolean(' + node + ' && !' + node + '.disabled)'), selector);
      await evaluate(node + '.click()');
    };
    await wait(() => evaluate('[...document.querySelectorAll(".feature-link")].some(b=>/能力中心|Capability Center/i.test(b.textContent))'), "capabilities");
    await evaluate('[...document.querySelectorAll(".feature-link")].find(b=>/能力中心|Capability Center/i.test(b.textContent)).click()');
    await click(".capability-nav button:nth-child(2)");
    await click(".remote-mcp summary");
    for (const [key, value] of Object.entries({ name: "demo", endpoint: "https://reports.example.test/mcp", credential: "synthetic-private-key" })) {
      await evaluate('document.querySelector(".remote-mcp input[name=' + key + ']").focus()');
      await call("Input.insertText", { text: value });
    }
    await click(".remote-mcp form button");
    await wait(() => evaluate('document.querySelector(".remote-mcp article")?.textContent.includes("@demo")'), "MCP added");
    assert.ok(await evaluate('document.querySelector(".remote-mcp input[name=credential]").value === ""'));
    await evaluate("window.confirm = () => true");
    await click(".remote-mcp article button:last-child");
    await wait(() => evaluate('!document.querySelector(".remote-mcp article")'), "MCP removed");
    await click(".manage-skills");
    await click(".capability-center .hub-actions button:nth-child(2)");
    await wait(() => evaluate('document.querySelectorAll(".skill-market li").length === 20'), "first batch");
    await evaluate(`(() => {
      const send = window.fetch;
      window.pageRequests = 0;
      window.fetch = (url, options) => {
        if (String(url).includes("/skillhub?page=2") && ++window.pageRequests === 1)
          return Promise.resolve(Response.json({error:"hubUnavailable"}, {status:502}));
        return send(url, options);
      };
      const view = document.querySelector(".automation-view");
      view.scrollTop = view.scrollHeight;
    })()`);
    await wait(() => evaluate('!!document.querySelector(".hub-more span")'), "retry after failed automatic load");
    assert.equal(await evaluate('document.querySelectorAll(".skill-market li").length'), 20);
    await click(".hub-more button");
    await wait(() => evaluate('document.querySelectorAll(".skill-market li").length === 21 && !document.querySelector(".hub-more button")'), "deduplicated last batch");
    assert.equal(await evaluate("window.pageRequests"), 2);
    const offset = await evaluate('document.querySelector(".automation-view").scrollTop');
    assert.ok(offset > 0);
    await click(".skill-market li:last-child button");
    await wait(() => evaluate('!!document.querySelector(".skill-market .automation-row button")'), "scrolled detail");
    assert.equal(await evaluate('document.querySelector(".automation-view").scrollTop'), 0);
    await click(".skill-market .automation-row button");
    await wait(() => evaluate('document.querySelectorAll(".skill-market li").length === 21'), "preserved list");
    assert.equal(await evaluate('document.querySelector(".automation-view").scrollTop'), offset);
    const resize = width => call("Emulation.setDeviceMetricsOverride", { width, height: 780, deviceScaleFactor: 1, mobile: width < 740 });
    await resize(1280);
    await click(".capability-center .hub-actions button:nth-child(2)");
    await wait(() => evaluate('document.querySelectorAll(".skill-market li").length === 20'), "desktop market");
    await evaluate('document.querySelector(".hub-more").scrollIntoView()');
    await wait(() => evaluate('document.querySelectorAll(".skill-market li").length === 21'), "desktop auto load");
    assert.equal(await evaluate("window.pageRequests"), 3);
    await resize(390);
    await evaluate('document.querySelector(".skill-market input").focus()');
    await call("Input.insertText", { text: "Demo" });
    await click(".skill-market form button");
    await wait(() => evaluate('document.querySelectorAll(".skill-market li").length === 1'), "new search replaces old batches");
    assert.equal(await evaluate('document.querySelector(".automation-view").scrollTop'), 0);
    console.log("SkillHub scroll loading, retry, deduplication, detail return and search reset verified");
    await click(".skill-market li button");
    await click(".skill-market .automation-primary");
    await wait(() => evaluate('document.querySelector(".skill-market pre")?.textContent.includes("HUB-V2.0.0")'), "preview");
    assert.ok(await evaluate('document.querySelector(".automation-view").scrollWidth <= document.querySelector(".automation-view").clientWidth'));
    await evaluate("window.confirm = () => true");
    await click(".skill-market .automation-primary");
    await wait(() => evaluate('document.querySelector(".capability-skills")?.textContent.includes("demo-market")'), "installed");
    await click(".capability-skills .skill-use summary");
    await click(".skill-use input[name=automatic]");
    await click(".skill-use input[name=textSummary]");
    await click(".skill-use button");
    await wait(() => evaluate('document.querySelector(".automation-empty[role=status]") && !document.querySelector(".skill-use button").disabled'), "save version options");
    await call("Page.navigate", { url: process.env.P5_TEST_URL });
    await wait(() => evaluate('Boolean(document.querySelector(".composer textarea"))'), "composer");
    await evaluate('document.querySelector(".composer textarea").focus()');
    await call("Input.insertText", { text: "demo-market" });
    await wait(() => evaluate('document.querySelector(".skill-matches button")?.textContent.includes("2.0.0")'), "automatic suggestion");
    await click(".skill-matches button");
    await wait(() => evaluate('document.querySelector(".attached-artifacts:not(.skill-matches) button")?.textContent.includes("demo-market")'), "manual selection");
    await evaluate('[...document.querySelectorAll(".feature-link")].find(b=>/能力中心|Capability Center/i.test(b.textContent)).click()');
    await evaluate("window.confirm = () => true");
    await click(".capability-skills .hub-actions button:last-child");
    await wait(() => evaluate('!document.querySelector(".capability-skills")?.textContent.includes("demo-market")'), "removed");
    const admin = { email: "ops@example.test", password: process.env.P5_TEST_ACCOUNT_PASSWORD };
    assert.equal(await evaluate(`fetch("/api/admin/auth/sign-in/email", {method:"POST",
      headers:{"Content-Type":"application/json"}, body:JSON.stringify(${JSON.stringify(admin)})}).then(r=>r.ok)`), true);
    await call("Page.navigate", { url: process.env.P5_TEST_URL + "/admin/configuration?workspace=" + workspace + "&tab=mcp" });
    await click("#config-panel-mcp .admin-resource-filters button.admin-secondary");
    await wait(() => evaluate('document.querySelector("#config-tab-skills")?.getAttribute("aria-selected") === "true"'), "admin skill permissions");
    assert.equal(await evaluate('new URL(location.href).searchParams.get("workspace")'), workspace);
    console.log("Chrome MCP add/remove, SkillHub management, installation, suggestion, selection, uninstall and admin shortcut verified");
  });
}
